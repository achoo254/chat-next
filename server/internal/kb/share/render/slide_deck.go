package render

import (
	"strings"
)

// buildSlides lays out the deck of a text: cover, TL;DR (from the first
// callout of the overview), table of contents, one section slide per
// heading followed by its blocks, end. Only the first maxSlides are kept;
// the count goes on past them so table-of-contents targets stay those of
// the KB.
func buildSlides(title string, secs []section) []slide {
	var out []slide
	total := 0
	emit := func(ss ...slide) {
		for _, s := range ss {
			if total < maxSlides {
				out = append(out, s)
			}
			total++
		}
	}
	emit(slide{Kind: "cover", Term: title})
	tldrRaw, tldrAnchor := "", ""
	if len(secs) > 0 {
		if s, raw := tldrSlide(secs[0].Text); raw != "" {
			emit(s)
			tldrRaw, tldrAnchor = raw, secs[0].Anchor
		}
	}
	toc := -1
	for _, s := range secs {
		if s.Heading != "" {
			toc = len(out)
			emit(slide{Kind: "toc"})
			break
		}
	}
	for _, s := range secs {
		if s.Heading != "" {
			out[toc].Items = append(out[toc].Items, s.Heading)
			out[toc].Goto = append(out[toc].Goto, total+1)
			emit(slide{Kind: "section", Anchor: s.Anchor, Term: s.Heading})
		}
		for _, b := range splitBlocks(s.Text) {
			if tldrRaw != "" && s.Anchor == tldrAnchor && b.typ == "quote" && b.raw == tldrRaw {
				continue
			}
			emit(blockSlides(b, s.Anchor, 0)...)
		}
	}
	emit(slide{Kind: "end", Term: title})
	return out
}

// tldrSlide reads the first > [!TLDR] callout of the overview into a slide
// of its points; raw is the callout's source, or "" when there is none.
func tldrSlide(overview string) (slide, string) {
	for _, b := range splitBlocks(overview) {
		if b.typ != "quote" || !tldrPrefix.MatchString(b.text) {
			continue
		}
		var points []string
		for _, in := range splitBlocks(strings.TrimSpace(tldrPrefix.ReplaceAllString(b.text, ""))) {
			switch in.typ {
			case "list":
				points = append(points, in.items...)
			case "paragraph":
				points = append(points, in.text)
			}
		}
		if len(points) > 0 {
			return slide{Kind: "tldr", Items: points}, b.raw
		}
	}
	return slide{}, ""
}
