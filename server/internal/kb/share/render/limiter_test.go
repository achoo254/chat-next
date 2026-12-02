package render

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestLimiterBoundsAndWaits(t *testing.T) {
	l := NewLimiter(1)
	if err := l.acquire(context.Background()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := l.Document(ctx, "a", Options{}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Document with no free slot: err = %v", err)
	}
	if _, err := l.Slides(ctx, "t", "a", Options{}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Slides with no free slot: err = %v", err)
	}
	l.release()
	doc, err := l.Document(context.Background(), "a", Options{})
	if err != nil || len(doc.Sections) != 1 {
		t.Fatalf("Document after release: %v, %+v", err, doc)
	}
	// The slot came back after the render.
	if _, err := l.Slides(context.Background(), "t", "a", Options{}); err != nil {
		t.Fatal(err)
	}
}

func TestNewLimiterAtLeastOne(t *testing.T) {
	if got := cap(NewLimiter(0).slots); got != 1 {
		t.Fatalf("cap = %d", got)
	}
}
