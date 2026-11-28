package media

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"

	appv1 "app.local/server/gen/app/v1"
)

// StoreServerImage stores a still image the server itself holds (a picture
// of a built-in sticker pack) as a server-owned photo (owner 0), stripped,
// with S and M renditions; the same bytes are stored once per tenant.
func (s *Service) StoreServerImage(ctx context.Context, data []byte) (*File, error) {
	return s.storeServerImage(ctx, data)
}

// OwnCopy returns me's file with exactly data, storing data as a new file of
// me (UploadStream: quota, rate and content checks) when me has none. A copy
// me already has costs no upload, so sending the same sticker again does not
// use the upload rate.
func (s *Service) OwnCopy(ctx context.Context, me int64, kind appv1.MediaKind, fileName string, data []byte) (*File, error) {
	sum := sha256.Sum256(data)
	existing, err := s.findOwn(ctx, s.pool, me, hex.EncodeToString(sum[:]), int64(len(data)), kind)
	if err != nil || existing != nil {
		return existing, err
	}
	return s.UploadStream(ctx, me, StreamUpload{Kind: kind, FileName: fileName, Body: bytes.NewReader(data)})
}
