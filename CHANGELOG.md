# Changelog

## 0.3.0

- Fenced and inline code retains CJK comments, strings and fullwidth punctuation. When only code contains these characters, the selected English input policy applies.
- `!raw` accepts CJK and fullwidth characters inside code. The same characters in prose or paths still block submission.
- English words and identifiers such as `translateX`, `translations/` and `Chinese locale` pass the input checks.
