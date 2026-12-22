package replyassist

import (
	appv1 "app.local/server/gen/app/v1"
)

// profileInput is an UpsertContactProfileRequest after its checks.
type profileInput struct {
	displayName, addressForm, role, department, notes string
	projects                                          []string
	// setSummary / setTopics: the request changes the AI fields.
	setSummary, setTopics bool
	summary               string
	topics                []string
	// sourceChat is the chat an AI wrote the AI fields from; 0: the owner did.
	sourceChat int64
}

// summaryArg is the SQL value of ai_summary: nil keeps the stored one.
func (in profileInput) summaryArg() *string {
	if !in.setSummary {
		return nil
	}
	return &in.summary
}

// topicsArg is the SQL value of ai_topics: nil keeps the stored ones.
func (in profileInput) topicsArg() []string {
	if !in.setTopics {
		return nil
	}
	return in.topics
}

// cleanProfile checks the fields of m.
func cleanProfile(m *appv1.UpsertContactProfileRequest) (profileInput, error) {
	var in profileInput
	var ok bool
	if m.GetUserId() <= 0 {
		return in, invalid("user_id is required")
	}
	if in.role, ok = roleNames[m.GetRole()]; !ok {
		return in, invalid("role must be BOSS, COLLEAGUE, OTHER_DEPT or FAMILY")
	}
	if in.displayName, ok = cleanText(m.GetDisplayName(), maxShortField, false); !ok {
		return in, invalid("display_name must be up to 64 characters without control characters")
	}
	if in.addressForm, ok = cleanText(m.GetAddressForm(), maxShortField, false); !ok {
		return in, invalid("address_form must be up to 64 characters without control characters")
	}
	if in.department, ok = cleanText(m.GetDepartment(), maxShortField, false); !ok {
		return in, invalid("department must be up to 64 characters without control characters")
	}
	if in.notes, ok = cleanText(m.GetNotes(), maxNotes, true); !ok {
		return in, invalid("notes must be up to 2000 characters")
	}
	if in.projects, ok = cleanList(m.GetProjects()); !ok {
		return in, invalid("projects holds at most 20 names of up to 64 characters")
	}
	if m.AiSummary != nil {
		in.setSummary = true
		if in.summary, ok = cleanText(m.GetAiSummary(), maxSummary, true); !ok {
			return in, invalid("ai_summary must be up to 2000 characters")
		}
	}
	if m.GetAiTopics() != nil {
		in.setTopics = true
		if in.topics, ok = cleanList(m.GetAiTopics().GetTopics()); !ok {
			return in, invalid("ai_topics holds at most 20 topics of up to 64 characters")
		}
	}
	if in.sourceChat = m.GetAiSourceChatId(); in.sourceChat < 0 || in.sourceChat != 0 && !in.setSummary && !in.setTopics {
		return in, invalid("ai_source_chat_id goes with ai_summary or ai_topics")
	}
	return in, nil
}
