package intelbot

import (
	"context"
	"errors"
	"fmt"

	"app.local/server/internal/botapi/wire"
	"github.com/jackc/pgx/v5"
)

// settings are an owner's choices for the daily digests (intel_bot_settings;
// the defaults while they have no row).
type settings struct {
	hour        int
	archTop     int
	intelDigest bool
	archDigest  bool
}

// Bounds of the settings, as the table's checks.
const (
	hourDefault    = 8
	archTopDefault = 5
	archTopMin     = 1
	archTopMax     = 20
)

// Keys of the settings buttons.
const (
	keyHourDown    = "h-"
	keyHourUp      = "h+"
	keyTopDown     = "a-"
	keyTopUp       = "a+"
	keyIntelDigest = "ti"
	keyArchDigest  = "ta"
)

var defaultSettings = settings{hour: hourDefault, archTop: archTopDefault, intelDigest: true, archDigest: true}

// apply changes st by the button key: the hour wraps around the day, the
// number of items stays within its bounds. False for an unknown key.
func (st *settings) apply(key string) bool {
	switch key {
	case keyHourDown:
		st.hour = (st.hour + 23) % 24
	case keyHourUp:
		st.hour = (st.hour + 1) % 24
	case keyTopDown:
		st.archTop = max(archTopMin, st.archTop-1)
	case keyTopUp:
		st.archTop = min(archTopMax, st.archTop+1)
	case keyIntelDigest:
		st.intelDigest = !st.intelDigest
	case keyArchDigest:
		st.archDigest = !st.archDigest
	default:
		return false
	}
	return true
}

func (s *Service) loadSettings(ctx context.Context, owner int64) (settings, error) {
	st := defaultSettings
	var hour, top int16
	err := s.cfg.Pool.QueryRow(ctx, `SELECT digest_hour, arch_top, intel_digest, arch_digest FROM intel_bot_settings WHERE user_id = $1`,
		owner).Scan(&hour, &top, &st.intelDigest, &st.archDigest)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return defaultSettings, nil
	case err != nil:
		return settings{}, fmt.Errorf("intelbot: load settings: %w", err)
	}
	st.hour, st.archTop = int(hour), int(top)
	return st, nil
}

func (s *Service) saveSettings(ctx context.Context, owner int64, st settings) error {
	if _, err := s.cfg.Pool.Exec(ctx, `
		INSERT INTO intel_bot_settings (user_id, digest_hour, arch_top, intel_digest, arch_digest, updated_at)
		VALUES ($1, $2, $3, $4, $5, now())
		ON CONFLICT (user_id) DO UPDATE SET digest_hour = $2, arch_top = $3, intel_digest = $4, arch_digest = $5, updated_at = now()`,
		owner, st.hour, st.archTop, st.intelDigest, st.archDigest); err != nil {
		return fmt.Errorf("intelbot: save settings: %w", err)
	}
	return nil
}

// settingsMessage shows st with the buttons that change it.
func (c copyText) settingsMessage(st settings) (string, *wire.ReplyMarkup) {
	onOff := func(v bool) string {
		if v {
			return c.on
		}
		return c.off
	}
	text := fmt.Sprintf(c.settingsF, st.hour, st.archTop, onOff(st.intelDigest), onOff(st.archDigest))
	return text, keyboard(
		[]wire.InlineButton{callbackButton(c.btnHourDown, dataSetting(keyHourDown)), callbackButton(c.btnHourUp, dataSetting(keyHourUp))},
		[]wire.InlineButton{callbackButton(c.btnTopDown, dataSetting(keyTopDown)), callbackButton(c.btnTopUp, dataSetting(keyTopUp))},
		[]wire.InlineButton{callbackButton(fmt.Sprintf(c.btnIntelDigestF, onOff(st.intelDigest)), dataSetting(keyIntelDigest))},
		[]wire.InlineButton{callbackButton(fmt.Sprintf(c.btnArchDigestF, onOff(st.archDigest)), dataSetting(keyArchDigest))},
	)
}
