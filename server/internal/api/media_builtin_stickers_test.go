package api_test

import (
	"encoding/json"
	"path"
	"testing"
	"time"

	"app.local/server/internal/stickers"
)

// waitBuiltinStickers waits until the server stored the pictures of the
// built-in sticker packs, which it does in the background once it starts, and
// returns the names of their objects (originals and renditions, the last
// element of the key). Tests that look at
// what an upload stored leave these out, so the built-in pictures neither race
// with nor count in their assertions. The pack rows are written after every
// picture is stored, so a complete pack means the pictures are all there.
func (e *mediaEnv) waitBuiltinStickers(t *testing.T) map[string]bool {
	t.Helper()
	packs, err := stickers.Builtin()
	if err != nil {
		t.Fatal(err)
	}
	want := 0
	for _, p := range packs {
		want += len(p.Stickers)
	}
	deadline := time.Now().Add(3 * time.Minute) // decoding 24 pictures under -race is slow
	for {
		var n int
		if err := e.store.Pool().QueryRow(t.Context(), `
			SELECT count(*) FROM sticker_pack_items si JOIN sticker_packs sp ON sp.id = si.pack_id
			WHERE sp.owner_id = 0 AND si.file_id IS NOT NULL`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n == want {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the built-in sticker pictures were not stored: %d of %d", n, want)
		}
		time.Sleep(20 * time.Millisecond)
	}
	rows, err := e.store.Pool().Query(t.Context(), `
		SELECT f.object_key, f.sizes::text FROM files f
		JOIN sticker_pack_items si ON si.file_id = f.id JOIN sticker_packs sp ON sp.id = si.pack_id AND sp.owner_id = 0`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	keys := map[string]bool{}
	for rows.Next() {
		var key, sizes string
		if err := rows.Scan(&key, &sizes); err != nil {
			t.Fatal(err)
		}
		keys[path.Base(key)] = true
		var renditions []struct {
			Key string `json:"k"`
		}
		if err := json.Unmarshal([]byte(sizes), &renditions); err != nil {
			t.Fatal(err)
		}
		for _, r := range renditions {
			keys[path.Base(r.Key)] = true
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return keys
}
