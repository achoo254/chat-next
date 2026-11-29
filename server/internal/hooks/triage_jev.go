package hooks

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"

	"app.local/server/internal/hooks/format"
)

// jevURL is TypeSafe's System One endpoint (typed judgments).
const jevURL = "https://api.typesafe.ai/v1/systemone"

// JevJudge asks TypeSafe Jev to pick the level of an alert group. Only the
// alert's name, severity label, summary, host, app and count are sent.
type JevJudge struct {
	Key    string
	Client *http.Client
	// URL overrides jevURL (tests).
	URL string
}

type jevQuestion struct {
	Type         string            `json:"type"`
	Instructions string            `json:"instructions"`
	Criteria     map[string]string `json:"criteria"`
}

type jevAnswer struct {
	Choice        string             `json:"choice"`
	Probabilities map[string]float64 `json:"probabilities"`
}

// Level implements Judge.
func (j JevJudge) Level(ctx context.Context, alert format.AlertInfo) (Level, float64, error) {
	body, err := json.Marshal(map[string]any{
		"model": "jev-latest",
		"state": map[string]any{"alert": alert},
		"questions": map[string]jevQuestion{"level": {
			Type: "choice",
			Instructions: "A monitoring alert fired on the personal servers of a solo developer who runs a few small web apps (`alert`: name, severity label, summary, host, app, how many alerts in the group). " +
				"How much does it need him right now? He reads urgent alerts at once, even at night; watch alerts silently when he next looks; minor alerts once an hour in a digest.",
			Criteria: map[string]string{
				"urgent": "Users are affected now or soon: an app or the server is down, data may be lost, a disk or memory is about to run out, a backup or certificate is failing.",
				"watch":  "Something degraded that may get worse and should be looked at today, but users are not hurt yet.",
				"minor":  "Noise or a self-healing blip: a short spike, a slow request, a check that flaps, nothing to do now.",
			},
		}},
	})
	if err != nil {
		return "", 0, err
	}
	url := j.URL
	if url == "" {
		url = jevURL
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return "", 0, err
	}
	req.Header.Set("Authorization", "Bearer "+j.Key)
	req.Header.Set("Content-Type", "application/json")
	client := j.Client
	if client == nil {
		client = http.DefaultClient
	}
	res, err := client.Do(req)
	if err != nil {
		return "", 0, fmt.Errorf("jev: %w", err)
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		return "", 0, fmt.Errorf("jev: HTTP %d", res.StatusCode)
	}
	var out struct {
		Answers map[string]jevAnswer `json:"answers"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return "", 0, fmt.Errorf("jev: decode: %w", err)
	}
	a := out.Answers["level"]
	switch Level(a.Choice) {
	case LevelUrgent, LevelWatch, LevelMinor:
		return Level(a.Choice), a.Probabilities[a.Choice], nil
	}
	return "", 0, fmt.Errorf("jev: no usable level %q", a.Choice)
}
