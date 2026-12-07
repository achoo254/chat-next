// A small in-memory MetricsService for tests: whether metric boards are on,
// the boards, their sources and no metrics. Enough for a board's «Nguồn dữ
// liệu» tab.
// Never imported by production code.
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ConnectRouter } from "@connectrpc/connect";
import { MetricBoardSchema, MetricSourceKind, MetricSourceSchema, MetricSourceStatus, MetricsService } from "@achoo254/chat-proto/metrics";

export interface FakeMetricSource {
	readonly id: number;
	readonly boardId: number;
	readonly name: string;
	readonly kind?: MetricSourceKind;
	readonly status?: MetricSourceStatus;
	readonly paused?: boolean;
}

export class FakeMetrics {
	enabled = true;
	readonly boards: { id: number; name: string }[] = [];
	readonly sources: FakeMetricSource[] = [];
	/** Calls, in order. */
	readonly calls: string[] = [];

	private gate(): void {
		if (!this.enabled) throw new ConnectError("metrics_disabled: metric boards are off", Code.FailedPrecondition);
	}

	routes(router: ConnectRouter): void {
		router.service(MetricsService, {
			getMetricsStatus: () => {
				this.calls.push("status");
				return { enabled: this.enabled };
			},
			listMetricBoards: () => {
				this.gate();
				this.calls.push("boards");
				return { boards: this.boards.map((b) => create(MetricBoardSchema, { id: BigInt(b.id), name: b.name })) };
			},
			listBoardMetrics: (req) => {
				this.gate();
				this.calls.push(`metrics:${req.boardId}`);
				return { metrics: [] };
			},
			listMetricSources: (req) => {
				this.gate();
				this.calls.push(`sources:${req.boardId}`);
				return {
					sources: this.sources
						.filter((s) => BigInt(s.boardId) === req.boardId)
						.map((s) =>
							create(MetricSourceSchema, {
								id: BigInt(s.id),
								boardId: BigInt(s.boardId),
								name: s.name,
								kind: s.kind ?? MetricSourceKind.MANUAL,
								status: s.status ?? MetricSourceStatus.OK,
								paused: s.paused ?? false,
							}),
						),
				};
			},
		});
	}
}
