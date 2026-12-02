package render

import (
	"context"
	"html/template"
)

// Limiter bounds how many texts render at once. A render cannot be stopped
// once the parser starts, so the context only bounds the wait for a slot.
type Limiter struct {
	slots chan struct{}
}

// NewLimiter returns a Limiter allowing n concurrent renders; n below 1
// counts as 1.
func NewLimiter(n int) *Limiter {
	return &Limiter{slots: make(chan struct{}, max(n, 1))}
}

func (l *Limiter) acquire(ctx context.Context) error {
	select {
	case l.slots <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (l *Limiter) release() { <-l.slots }

// Document is Document under the limit; it returns ctx.Err() when no slot
// frees before ctx ends.
func (l *Limiter) Document(ctx context.Context, markdown string, o Options) (Rendered, error) {
	if err := l.acquire(ctx); err != nil {
		return Rendered{}, err
	}
	defer l.release()
	return Document(markdown, o)
}

// Slides is Slides under the limit; it returns ctx.Err() when no slot frees
// before ctx ends.
func (l *Limiter) Slides(ctx context.Context, title, markdown string, o Options) (template.HTML, error) {
	if err := l.acquire(ctx); err != nil {
		return "", err
	}
	defer l.release()
	return Slides(title, markdown, o)
}
