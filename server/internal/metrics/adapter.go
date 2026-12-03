package metrics

import (
	"context"
	"errors"
	"time"

	"app.local/server/internal/metrics/reader"
	"app.local/server/internal/metrics/sheet"
)

// An Adapter brings the items of one kind of source (chat now; file,
// webhook and manual later) to the reading core, which owns templates,
// raw items and values (ingest.go). Adapters speak their source and know
// its filter; the core never sees an item a filter dropped. Like the
// bridge's adapters (ADR 0022, 0023) the contract is a Go interface inside
// one process.
type Adapter interface {
	// Kind is the sources.kind the adapter serves.
	Kind() string
	// Fetch returns the items of src after since (an adapter cursor, 0 at
	// first), at most limit, oldest first, and the cursor after them.
	Fetch(ctx context.Context, q querier, src SourceRef, since int64, limit int) (Batch, error)
	// Lookup returns the items behind refs as they are now (edited, or
	// deleted with Deleted set); refs gone or no longer passing the filter
	// are left out.
	Lookup(ctx context.Context, q querier, src SourceRef, refs []string) ([]Item, error)
}

// ErrSourceUnavailable: the source cannot be read now (the owner left the
// chat, the chat is gone); the source shows an error and keeps its values.
var ErrSourceUnavailable = errors.New("metrics: source unavailable")

// SourceRef is what an adapter needs of a source.
type SourceRef struct {
	ID      int64
	OwnerID int64
	// Config is sources.config as stored.
	Config []byte
	// ChatID is the chat of a chat source.
	ChatID int64
	// BackfillFrom is the oldest item time wanted (nil: no bound).
	BackfillFrom *time.Time
}

// Item is one thing a source received. Text is read in memory and never
// stored: a raw item keeps Ref and a digest only.
type Item struct {
	// Ref is unique within the source (raw_items.external_ref).
	Ref string
	// ChatID and Seq name the message of a chat item.
	ChatID, Seq int64
	At          time.Time
	EditVersion int
	Text        string
	Deleted     bool
	// Sheet is a file item's workbook (read with the sheet templates);
	// FileVersionID names its version.
	Sheet         *sheet.Workbook
	FileVersionID int64
	// Digest stands for the item's content (the file's or the request's
	// SHA-256); nil: the SHA-256 of Text.
	Digest []byte
	// Preread holds values already read (a webhook's JSON, by its keys
	// template); nil: the templates read the item.
	Preread *Preread
}

// Preread is an item read before it reached the core.
type Preread struct {
	TemplateID int64
	Result     reader.Result
}

// Batch is one Fetch.
type Batch struct {
	Items []Item
	// Next is the cursor after the items (and after what the filter
	// dropped); More reports that items may remain after it.
	Next int64
	More bool
}
