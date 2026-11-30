package replyassist

import (
	"context"
	"fmt"

	appv1 "app.local/server/gen/app/v1"
)

// GetReplySettings reads owner's caps, defaults and today's runs.
func (s *Service) GetReplySettings(ctx context.Context, owner int64) (*appv1.GetReplySettingsResponse, error) {
	u, err := loadUsage(ctx, s.pool, owner, s.today())
	if err != nil {
		return nil, err
	}
	settings, err := loadDefaults(ctx, s.pool, owner)
	if err != nil {
		return nil, err
	}
	settings.DailyCap, settings.OpusCap = int32(u.DailyCap), int32(u.OpusCap)
	return &appv1.GetReplySettingsResponse{
		Settings:  settings,
		RunsToday: int32(u.Runs), OpusRunsToday: int32(u.OpusRuns),
	}, nil
}

// SetReplySettings changes owner's caps, and the defaults given (one left
// unspecified keeps its value).
func (s *Service) SetReplySettings(ctx context.Context, owner int64, in *appv1.ReplySettings) (*appv1.ReplySettings, error) {
	daily, opus := in.GetDailyCap(), in.GetOpusCap()
	if daily < 1 || daily > MaxDailyCap {
		return nil, invalid("daily_cap must be 1 to 500")
	}
	if opus < 0 || opus > daily {
		return nil, invalid("opus_cap must be 0 to daily_cap")
	}
	private, err := triggerName(in.GetPrivateTrigger())
	if err != nil {
		return nil, err
	}
	group, err := triggerName(in.GetGroupTrigger())
	if err != nil {
		return nil, err
	}
	model, err := modelName(in.GetModel())
	if err != nil {
		return nil, err
	}
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO advisor_profiles (user_id, reply_daily_cap, reply_opus_cap, reply_auto_private, reply_auto_group, reply_model)
		VALUES ($1, $2, $3, $4 <> 'manual', $5 <> 'manual', coalesce(nullif($6, ''), 'auto'))
		ON CONFLICT (user_id) DO UPDATE SET reply_daily_cap = excluded.reply_daily_cap,
			reply_opus_cap = excluded.reply_opus_cap,
			reply_auto_private = CASE WHEN $4 = '' THEN advisor_profiles.reply_auto_private ELSE excluded.reply_auto_private END,
			reply_auto_group = CASE WHEN $5 = '' THEN advisor_profiles.reply_auto_group ELSE excluded.reply_auto_group END,
			reply_model = CASE WHEN $6 = '' THEN advisor_profiles.reply_model ELSE excluded.reply_model END,
			updated_at = now()`, owner, daily, opus, private, group, model); err != nil {
		return nil, fmt.Errorf("replyassist: set reply settings: %w", err)
	}
	out, err := loadDefaults(ctx, s.pool, owner)
	if err != nil {
		return nil, err
	}
	out.DailyCap, out.OpusCap = daily, opus
	return out, nil
}
