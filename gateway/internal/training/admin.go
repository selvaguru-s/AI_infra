package training

import (
	"context"
	"fmt"
	"regexp"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

var (
	uuidRE      = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	requestIDRE = regexp.MustCompile(`^req_[0-9a-f]{24}$`)
)

// Admin deletes collected samples (Phase 5, F4). The dashboard's ClickHouse user is read-only, so deletes go through the gateway,
// which has already checked the caller's role.
type Admin struct{ CH *reqlog.ClickHouse }

// DeleteSamples removes one sample (requestID set) or every sample of a project (requestID empty). The statement is built only from
// values that passed the strict patterns below, and always carries the org: another tenant's rows can never match.
func (a Admin) DeleteSamples(ctx context.Context, orgID, projectID, requestID string) error {
	if !uuidRE.MatchString(orgID) || !uuidRE.MatchString(projectID) || (requestID != "" && !requestIDRE.MatchString(requestID)) {
		return fmt.Errorf("training delete: invalid id")
	}
	db := a.CH.Database
	if db == "" {
		db = "gateway"
	}
	where := fmt.Sprintf("org_id = '%s' AND project_id = '%s'", orgID, projectID)
	if requestID != "" {
		where += fmt.Sprintf(" AND request_id = '%s'", requestID)
	}
	_, err := a.CH.Exec(ctx, fmt.Sprintf("DELETE FROM %s.training_samples WHERE %s SETTINGS lightweight_deletes_sync = 2", db, where))
	return err
}
