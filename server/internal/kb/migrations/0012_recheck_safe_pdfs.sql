-- PDFs judged safe before checkPDF read objects that start inside the data
-- of a stream (a stream declared shorter than its bytes can hide an object
-- with /AA there): their verdict is cleared, and each is checked again the
-- first time it is opened (file_view.go), unchecked until then. Verdicts of
-- active and unknown stand: the new rule only finds more.
--
-- Data only: the previous binary checks a cleared file the same way.

-- +goose Up

SET LOCAL lock_timeout = '5s';

UPDATE kb.files SET pdf_check = NULL WHERE pdf_check = 'safe';

-- +goose Down

-- Nothing to undo: a cleared file is checked again when opened.
SELECT 1;
