package alerts

import (
	"context"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	eventStream = "gw:events"
	eventGroup  = "alerts"
)

// RedisEvents reads the gateway's budget events through a consumer group (each event is handled by exactly one worker and
// stays pending until acknowledged, so a crash between reading and creating the alert loses nothing).
type RedisEvents struct {
	RDB      *redis.Client
	Consumer string
	ready    bool
}

func (r *RedisEvents) Next(ctx context.Context) ([]BudgetEvent, func(context.Context) error, error) {
	if !r.ready {
		// "$": only events from now on. Old events (up to 10,000 are retained) describe past periods and must not fire alerts.
		if err := r.RDB.XGroupCreateMkStream(ctx, eventStream, eventGroup, "$").Err(); err != nil && !isBusy(err) {
			return nil, nil, err
		}
		r.ready = true
	}
	if r.Consumer == "" {
		r.Consumer = "alerts-1"
	}
	// first anything left pending (an earlier tick that did not acknowledge), then new entries
	var msgs []redis.XMessage
	pend, _, err := r.RDB.XAutoClaim(ctx, &redis.XAutoClaimArgs{Stream: eventStream, Group: eventGroup, Consumer: r.Consumer, MinIdle: 30 * time.Second, Start: "0", Count: 100}).Result()
	if err != nil && err != redis.Nil {
		return nil, nil, err
	}
	msgs = append(msgs, pend...)
	if len(msgs) == 0 {
		res, err := r.RDB.XReadGroup(ctx, &redis.XReadGroupArgs{Group: eventGroup, Consumer: r.Consumer, Streams: []string{eventStream, ">"}, Count: 100, Block: 200 * time.Millisecond}).Result()
		if err != nil && err != redis.Nil {
			return nil, nil, err
		}
		for _, s := range res {
			msgs = append(msgs, s.Messages...)
		}
	}
	var evs []BudgetEvent
	ids := make([]string, 0, len(msgs))
	for _, m := range msgs {
		ids = append(ids, m.ID)
		v := func(k string) string { s, _ := m.Values[k].(string); return s }
		if v("type") != "budget.threshold" {
			continue
		}
		th, _ := strconv.Atoi(v("threshold"))
		spent, _ := strconv.ParseFloat(v("spent_usd"), 64)
		limit, _ := strconv.ParseFloat(v("limit_usd"), 64)
		evs = append(evs, BudgetEvent{Scope: v("scope"), Tag: v("tag"), KeyID: v("key_id"), KeyPrefix: v("key_prefix"), OrgID: v("org_id"), ProjectID: v("project_id"),
			Period: v("period"), PeriodID: v("period_id"), Threshold: th, SpentUSD: spent, LimitUSD: limit})
	}
	ack := func(ctx context.Context) error {
		if len(ids) == 0 {
			return nil
		}
		return r.RDB.XAck(ctx, eventStream, eventGroup, ids...).Err()
	}
	return evs, ack, nil
}

func isBusy(err error) bool {
	return err != nil && len(err.Error()) >= 9 && err.Error()[:9] == "BUSYGROUP"
}
