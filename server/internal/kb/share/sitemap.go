package share

import (
	"encoding/xml"
	"net/http"
)

// sitemapLimit is the most addresses one sitemap file may hold.
const sitemapLimit = 50000

type sitemapURL struct {
	Loc     string `xml:"loc"`
	LastMod string `xml:"lastmod"`
}

type urlSet struct {
	XMLName xml.Name     `xml:"urlset"`
	NS      string       `xml:"xmlns,attr"`
	URLs    []sitemapURL `xml:"url"`
}

// sitemap lists the public documents their owners let search engines list
// (plan kb-into-chat Q1); every other page carries noindex instead.
func (s *site) sitemap(w http.ResponseWriter, r *http.Request) {
	entries, err := s.cfg.KB.Sitemap(r.Context(), sitemapLimit)
	if err != nil {
		s.miss(w, r, err)
		return
	}
	set := urlSet{NS: "http://www.sitemaps.org/schemas/sitemap/0.9"}
	for _, e := range entries {
		set.URLs = append(set.URLs, sitemapURL{Loc: s.cfg.Origin + "/d/" + e.ID, LastMod: e.UpdatedAt.UTC().Format("2006-01-02")})
	}
	out, err := xml.MarshalIndent(set, "", " ")
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=600")
	_, _ = w.Write([]byte(xml.Header))
	_, _ = w.Write(out)
}
