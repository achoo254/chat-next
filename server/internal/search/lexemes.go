package search

// CapLexeme cuts a vifold token to LexemeMaxBytes on a rune boundary, the
// form every vector of the server stores, and reports whether it was cut.
func CapLexeme(token string) (string, bool) { return capLexeme(token) }

// TSQuery is the tsquery input (cast with ::tsquery) matching every token
// as a lexeme stored by the same rules, the last one (and any that was cut)
// as a prefix.
func TSQuery(tokens []string) string { return tsQuery(tokens) }
