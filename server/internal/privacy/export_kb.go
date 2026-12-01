package privacy

import (
	"archive/zip"
	"errors"
	"fmt"
	"io"

	"app.local/server/internal/kb"
)

// writeKB writes the knowledge base part (kb/) of the export. While the
// knowledge base does not serve its owner (before it moved into the chat)
// the export goes without it: the data is then read from the previous
// knowledge base.
func (w *exportWriter) writeKB() error {
	if w.s.kb == nil {
		return w.step()
	}
	err := w.s.kb.ExportAccount(w.ctx, w.job.userID, kbSink{w})
	if errors.Is(err, kb.ErrClosed) {
		w.s.logger.Warn("data export without the knowledge base: it is closed", "export_id", w.job.id, "err", err)
		return w.step()
	}
	if err != nil {
		return fmt.Errorf("privacy: export knowledge base: %w", err)
	}
	return w.step()
}

// kbSink puts the knowledge base entries into the export ZIP. Its files
// share the size cap with the chat's files, after them.
type kbSink struct{ w *exportWriter }

func (k kbSink) Text(name string) (io.Writer, error) { return k.w.entry(name) }

func (k kbSink) File(name string, size int64) (io.Writer, bool, error) {
	w := k.w
	if size < 0 || w.mediaSum+size > w.s.cfg.ExportMaxBytes {
		return nil, false, nil
	}
	if free, err := freeBytes(w.s.cfg.ExportDir); err == nil && free-size < w.s.cfg.MinFreeBytes {
		return nil, false, errExportTooBig
	}
	ew, err := w.zip.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store, Modified: w.s.now()})
	if err != nil {
		return nil, false, fmt.Errorf("privacy: zip entry %s: %w", name, err)
	}
	w.mediaSum += size
	return ew, true, nil
}
