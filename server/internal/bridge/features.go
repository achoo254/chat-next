package bridge

import "app.local/server/internal/bridge/feature"

// Featured is the part of Adapter that says, feature by feature, what the
// adapter can read from the other app and what Chat can change in it. Every
// Adapter is Featured; the name stays for code that only needs the features.
type Featured interface {
	Features() map[feature.Feature]feature.Support
}

// FeaturesOf returns what the adapter supports, by feature. A feature that is
// not in the map is not supported in either direction.
func FeaturesOf(a Adapter) map[feature.Feature]feature.Support {
	return a.Features()
}
