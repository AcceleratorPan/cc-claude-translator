# Changelog

## 0.3.0

The plugin and launcher now use `session-display`. See the [upgrade instructions](README.md#upgrading-from-02x) to copy older session caches.

- Fenced and inline code retains CJK comments, strings and fullwidth punctuation. When only code contains these characters, the selected English input policy applies.
- `!raw` accepts CJK and fullwidth characters inside code. The same characters in prose or paths still block submission.
- English words and identifiers such as `translateX`, `translations/` and `Chinese locale` pass the input checks.
