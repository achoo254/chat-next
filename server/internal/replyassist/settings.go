package replyassist

import (
	"context"
	"fmt"

	appv1 "app.local/server/gen/app/v1"
)

// GetReplySettings reads owner's caps and today's runs.
func (s *Service) GetReplySettings(ctx context.Context, owner int64) (*appv1.GetReplySettingsResponse, error) {
	u, err := loadUsage(ctx, s.pool, owner, s.today())
	if err != nil {
		return nil, err
	}
	return &appv1.GetReplySettingsResponse{
		Settings:  &appv1.ReplySettings{DailyCap: int32(u.DailyCap), OpusCap: int32(u.OpusCap)},
		RunsToday: int32(u.Runs), OpusRunsToday: int32(u.OpusRuns),
	}, nil
}

// SetReplySettings changes owner's caps.
func (s *Service) SetReplySettings(ctx context.Context, owner int64, in *appv1.ReplySettings) (*appv1.ReplySettings, error) {
	daily, opus := in.GetDailyCap(), in.GetOpusCap()
	if daily < 1 || daily > MaxDailyCap {
		return nil, invalid("daily_cap must be 1 to 500")
	}
	if opus < 0 || opus > daily {
		return nil, invalid("opus_cap must be 0 to daily_cap")
	}
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO advisor_profiles (user_id, reply_daily_cap, reply_opus_cap) VALUES ($1, $2, $3)
		ON CONFLICT (user_id) DO UPDATE SET reply_daily_cap = excluded.reply_daily_cap,
			reply_opus_cap = excluded.reply_opus_cap, updated_at = now()`, owner, daily, opus); err != nil {
		return nil, fmt.Errorf("replyassist: set reply settings: %w", err)
	}
	return &appv1.ReplySettings{DailyCap: daily, OpusCap: opus}, nil
}
