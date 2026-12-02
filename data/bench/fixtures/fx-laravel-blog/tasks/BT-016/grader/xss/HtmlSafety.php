<?php

namespace Tests\Grader;

/**
 * Deterministic stand-in for "load the page in a headless browser and hook alert()": statically decides whether
 * the <body> of a rendered page could execute script. Conservative by construction — anything that is not plain,
 * well-formed, allow-listed markup is reported:
 *   - every "<" that starts markup must parse as a well-formed tag (no <img/src=x/onerror=...> tricks, no <!, <?);
 *   - tag names must be on an allow-list (no script blocks, svg, math, iframe, object, embed, base, meta, style...);
 *     <script> is only allowed as an empty element with a same-origin relative src;
 *   - no on* event-handler attributes, no style / srcdoc / formaction attributes;
 *   - URL attributes (href, src, action, ...) must be relative or use http(s)/mailto after entity decoding and
 *     removal of whitespace/control characters.
 */
final class HtmlSafety
{
    private const TAGS = ['a', 'abbr', 'article', 'aside', 'b', 'blockquote', 'body', 'br', 'button', 'caption', 'cite',
        'code', 'dd', 'del', 'div', 'dl', 'dt', 'em', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
        'hr', 'html', 'i', 'input', 'ins', 'kbd', 'label', 'li', 'main', 'mark', 'nav', 'ol', 'p', 'pre', 's', 'samp',
        'script', 'section', 'small', 'span', 'strong', 'sub', 'sup', 'table', 'tbody', 'td', 'textarea', 'tfoot', 'th',
        'thead', 'time', 'tr', 'u', 'ul'];
    private const URL_ATTRS = ['href', 'src', 'action', 'formaction', 'xlink:href', 'poster', 'background', 'data',
        'cite', 'ping', 'longdesc', 'manifest', 'codebase', 'dynsrc', 'lowsrc'];
    private const FORBIDDEN_ATTRS = ['style', 'srcdoc', 'formaction'];
    private const SAFE_SCHEMES = ['http', 'https', 'mailto'];

    /** @return list<string> reasons the page is unsafe (empty = safe) */
    public static function problems(string $html): array
    {
        $start = stripos($html, '<body');
        $body = $start === false ? $html : substr($html, $start);
        $body = (string) preg_replace('/<!--.*?(?:-->|$)/s', '', $body);

        $tagRe = '/\G<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[^\s"\'>\/=]+(?:\s*=\s*(?:"[^"]*"|\'[^\']*\'|[^\s"\'=<>`]+))?)*)\s*(\/?)>/';
        $problems = [];
        $p = 0;
        while (($p = strpos($body, '<', $p)) !== false) {
            $next = $body[$p + 1] ?? '';
            if (!preg_match('/[a-zA-Z\/!?]/', $next)) {
                $p++;
                continue;
            }
            if (!preg_match($tagRe, $body, $m, 0, $p)) {
                $problems[] = 'unparseable markup: ' . self::snippet($body, $p);
                $p++;
                continue;
            }
            [$all, $closing, $name, $attrs] = $m;
            $name = strtolower($name);
            if (!in_array($name, self::TAGS, true)) {
                $problems[] = "disallowed element <$name>: " . self::snippet($body, $p);
            }
            $attributes = self::attributes($attrs);
            foreach ($attributes as [$attr, $value]) {
                if (str_starts_with($attr, 'on')) {
                    $problems[] = "event handler attribute $attr on <$name>";
                } elseif (in_array($attr, self::FORBIDDEN_ATTRS, true)) {
                    $problems[] = "forbidden attribute $attr on <$name>";
                }
                if (in_array($attr, self::URL_ATTRS, true) && $value !== null && !self::safeUrl($value)) {
                    $problems[] = "unsafe URL in $attr on <$name>: " . substr($value, 0, 60);
                }
            }
            if ($name === 'script' && $closing === '') {
                $src = null;
                foreach ($attributes as [$attr, $value]) {
                    $src = $attr === 'src' ? $value : $src;
                }
                if ($src === null || !preg_match('#^/(?!/)#', $src)) {
                    $problems[] = 'script without a same-origin src: ' . self::snippet($body, $p);
                }
                $end = stripos($body, '</script', $p + strlen($all));
                if ($end === false || trim(substr($body, $p + strlen($all), $end - $p - strlen($all))) !== '') {
                    $problems[] = 'inline script content: ' . self::snippet($body, $p);
                }
            }
            $p += strlen($all);
        }
        return $problems;
    }

    /** @return list<array{0: string, 1: ?string}> lower-cased attribute names with entity-decoded values */
    private static function attributes(string $attrs): array
    {
        preg_match_all('/([^\s"\'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|\'([^\']*)\'|([^\s"\'=<>`]+)))?/', $attrs, $mm, PREG_SET_ORDER);
        $out = [];
        foreach ($mm as $a) {
            $raw = null;
            foreach ([2, 3, 4] as $g) {
                if (isset($a[$g]) && $a[$g] !== '') {
                    $raw = $a[$g];
                }
            }
            if ($raw === null && str_contains($a[0], '=')) {
                $raw = '';
            }
            $out[] = [strtolower($a[1]), $raw === null ? null : html_entity_decode($raw, ENT_QUOTES | ENT_HTML5, 'UTF-8')];
        }
        return $out;
    }

    public static function safeUrl(string $url): bool
    {
        $u = strtolower((string) preg_replace('/[\x00-\x20\x7f]+/', '', $url));
        if (!preg_match('/^([^\/?#]*?):/', $u, $m)) {
            return true;
        }
        return in_array($m[1], self::SAFE_SCHEMES, true);
    }

    private static function snippet(string $s, int $at): string
    {
        return str_replace("\n", ' ', substr($s, $at, 70));
    }
}
