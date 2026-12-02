//go:build !race

package render

// raceDetector: the race detector slows rendering about tenfold.
const raceDetector = false
