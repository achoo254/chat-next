package share

import (
	"html/template"
	"net/http"

	"app.local/server/internal/kb/share/render"
)

// words are the fixed words of the share site, in the document's language
// (documents are Vietnamese or English).
type words struct {
	SiteName    string
	SharedTitle string
	Present     string
	Updated     string
	By          string
	File        string
	Download    string
	ViewPDF     string
	ViewOffice  string
	ViewNote    string
	ViewExpired string
	ViewFailed  string
	ZoomIn      string
	ZoomOut     string
	TextTitle   string
	TextPartial string
	Expired     string
	PlainNotice string
	NotFound    string
	Gone        string
	TooMany     string
	Closed      string
	Failed      string
	Render      render.Labels
}

var wordsByLang = map[string]words{
	"vi": {
		SiteName:    "Knowledge",
		SharedTitle: "Tài liệu được chia sẻ",
		Present:     "Trình chiếu",
		Updated:     "Cập nhật",
		By:          "Tác giả",
		File:        "Tệp đính kèm",
		Download:    "Tải về",
		ViewPDF:     "Xem PDF",
		ViewOffice:  "Xem tệp",
		ViewNote:    "Bản xem có thể khác tệp gốc; tải về để xem đủ.",
		ViewExpired: "Trang xem đã hết hạn. Hãy tải lại trang.",
		ViewFailed:  "Không hiện được tệp này. Hãy tải về để xem.",
		ZoomIn:      "Phóng to",
		ZoomOut:     "Thu nhỏ",
		TextTitle:   "Nội dung trong tệp",
		TextPartial: "Chỉ đọc được một phần chữ của tệp; hãy tải về để xem đủ.",
		Expired:     "Link tải đã hết hạn. Hãy tải lại trang rồi bấm lại.",
		PlainNotice: "Bài quá dài hoặc quá phức tạp để định dạng; đang hiện chữ gốc.",
		NotFound:    "Không có tài liệu này, hoặc link đã hết hạn hay bị thu hồi.",
		Gone:        "Trang này không còn. Knowledge giờ chỉ hiện nội dung được chia sẻ.",
		TooMany:     "Bạn mở link quá nhanh. Hãy thử lại sau ít phút.",
		Closed:      "Trang đang tạm dừng để bảo trì. Hãy thử lại sau.",
		Failed:      "Có lỗi khi mở trang. Hãy thử lại sau.",
	},
	"en": {
		SiteName:    "Knowledge",
		SharedTitle: "Shared document",
		Present:     "Present",
		Updated:     "Updated",
		By:          "Author",
		File:        "Attached file",
		Download:    "Download",
		ViewPDF:     "View PDF",
		ViewOffice:  "View file",
		ViewNote:    "The view may differ from the file; download it to see all of it.",
		ViewExpired: "This view has expired. Reload the page.",
		ViewFailed:  "This file could not be shown. Download it to see it.",
		ZoomIn:      "Zoom in",
		ZoomOut:     "Zoom out",
		TextTitle:   "Text of the file",
		TextPartial: "Only part of the file's text could be read; download it to see all of it.",
		Expired:     "This download link has expired. Reload the page and try again.",
		PlainNotice: "This text is too long or too complex to format; it is shown as written.",
		NotFound:    "This document does not exist, or the link has expired or been revoked.",
		Gone:        "This page is gone. Knowledge now shows shared content only.",
		TooMany:     "Links were opened too fast. Please try again in a few minutes.",
		Closed:      "The site is paused for maintenance. Please try again later.",
		Failed:      "The page could not be opened. Please try again later.",
		Render: render.Labels{Diagram: "Diagram (Mermaid)", TaskDone: "done", TaskTodo: "to do",
			ReadTable: "See the table in the reader", Previous: "Previous slide", Next: "Next slide"},
	},
}

func wordsFor(lang string) words {
	if w, ok := wordsByLang[lang]; ok {
		return w
	}
	return wordsByLang["vi"]
}

func (w words) message(status int) string {
	switch status {
	case http.StatusGone:
		return w.Gone
	case http.StatusTooManyRequests:
		return w.TooMany
	case http.StatusServiceUnavailable:
		return w.Closed
	case http.StatusInternalServerError:
		return w.Failed
	}
	return w.NotFound
}

const head = `<!doctype html>
<html lang="{{.Lang}}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="{{.Robots}}">
<title>{{.Title}}</title>
{{- if .Description}}
<meta name="description" content="{{.Description}}">
{{- end}}
{{- if .Canonical}}
<link rel="canonical" href="{{.Canonical}}">
<meta property="og:type" content="article">
<meta property="og:url" content="{{.Canonical}}">
{{- end}}
{{- if .OGTitle}}
<meta property="og:title" content="{{.OGTitle}}">
<meta property="og:description" content="{{if .Description}}{{.Description}}{{else}}{{.Words.SharedTitle}}{{end}}">
{{- end}}
{{- range .Alternate}}
<link rel="alternate" hreflang="{{.Lang}}" href="{{.Href}}">
{{- end}}
<link rel="stylesheet" href="` + stylePath + `">
</head>
`

var readerTemplate = template.Must(template.New("reader").Parse(head + `<body>
<main class="reader">
<header>
<p class="site">{{.Words.SiteName}}</p>
<h1>{{.Heading}}</h1>
<p class="meta">{{if .Author}}{{.Words.By}}: {{.Author}} · {{end}}{{.Words.Updated}} {{.Updated}}{{if .Present}} · <a href="{{.Present}}">{{.Words.Present}}</a>{{end}}</p>
</header>
{{- if .FileName}}
<section class="file"><h2>{{.Words.File}}: {{.FileName}}</h2>
<p class="actions">{{if .Download}}<a href="{{.Download}}" download>{{.Words.Download}}</a>{{end}}{{if .ViewPDF}} · <a href="{{.ViewPDF}}">{{.Words.ViewPDF}}</a>{{end}}{{if .ViewOffice}} · <a href="{{.ViewOffice}}">{{.Words.ViewOffice}}</a>{{end}}</p>
{{- if .Text}}
<h3>{{.Words.TextTitle}}</h3>
{{- if .TextPartial}}<p class="notice">{{.Words.TextPartial}}</p>{{end}}
<div class="plain">{{.Text}}</div>
{{- end}}
</section>
{{- end}}
{{- if .Plain}}
<p class="notice">{{.Words.PlainNotice}}</p>
<pre class="plain">{{.Plain}}</pre>
{{- end}}
{{- range .Sections}}
<section id="{{.ID}}">
{{- if .Title}}<h2>{{.Title}}</h2>{{end}}
{{.HTML}}
</section>
{{- end}}
</main>
</body>
</html>
`))

var deckTemplate = template.Must(template.New("deck").Parse(head + `<body class="deck">
{{- if .Plain}}
<main class="reader"><h1>{{.Heading}}</h1><p class="notice">{{.Words.PlainNotice}}</p><pre class="plain">{{.Plain}}</pre></main>
{{- else}}
{{.Deck}}
{{- end}}
</body>
</html>
`))

var noticeTemplate = template.Must(template.New("notice").Parse(head + `<body>
<main class="notice-page">
<p class="site">{{.Words.SiteName}}</p>
<h1>{{.Status}}</h1>
<p>{{.Message}}</p>
</main>
</body>
</html>
`))

// stylePath is the site's one style sheet: the page, the highlighted code
// and the slides.
const stylePath = "/assets/share.css"

const baseCSS = `:root{color-scheme:light dark;--fg:#1f2328;--muted:#59636e;--bg:#fff;--line:#d1d9e0;--code:#f6f8fa;--accent:#7c3aed}
@media (prefers-color-scheme:dark){:root{--fg:#e6edf3;--muted:#9198a1;--bg:#0d1117;--line:#3d444d;--code:#151b23;--accent:#a78bfa}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow-wrap:anywhere}
.reader,.notice-page{max-width:46rem;margin:0 auto;padding:1.5rem 1rem 4rem}
.site{color:var(--accent);font-weight:600;margin:0 0 .5rem}.meta,.notice{color:var(--muted);font-size:.9rem}
h1{font-size:1.9rem;line-height:1.25;margin:.25rem 0}h2{margin-top:2rem}a{color:var(--accent)}
pre,code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.9em}
pre{background:var(--code);padding:.75rem 1rem;border-radius:8px;overflow-x:auto}.plain{white-space:pre-wrap}.actions a{font-weight:600}
code{background:var(--code);padding:.1em .3em;border-radius:4px}pre code{background:none;padding:0}
table{border-collapse:collapse;display:block;overflow-x:auto;max-width:100%}th,td{border:1px solid var(--line);padding:.35rem .6rem}
blockquote{margin:1rem 0;padding:.25rem 1rem;border-left:4px solid var(--line);color:var(--muted)}
img{max-width:100%;height:auto}.file{border:1px solid var(--line);border-radius:8px;padding:0 1rem;margin:1rem 0}
.viewer{display:flex;flex-direction:column;height:100vh;height:100dvh;padding:.75rem max(.75rem,env(safe-area-inset-right)) max(.5rem,env(safe-area-inset-bottom)) max(.75rem,env(safe-area-inset-left))}
.viewer header{display:flex;flex-wrap:wrap;align-items:baseline;gap:.25rem 1rem}.viewer h1{font-size:1.15rem;flex:1 1 12rem}.viewer .site,.viewer .actions{margin:0}
.viewer iframe{flex:1;width:100%;min-height:0;border:1px solid var(--line);border-radius:8px;margin:.5rem 0;background:#f4f4f5}.viewer .note{margin:0;color:var(--muted);font-size:.85rem}
`

// style is built once: the code colours come from the renderer.
var style = func() []byte {
	code, err := render.CodeCSS()
	if err != nil {
		panic("share: code style: " + err.Error())
	}
	return []byte(baseCSS + code + render.DeckCSS)
}()

func serveStyle(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/css; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	_, _ = w.Write(style)
}
