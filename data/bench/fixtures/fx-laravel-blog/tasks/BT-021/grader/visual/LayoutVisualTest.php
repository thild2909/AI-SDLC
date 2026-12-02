<?php

namespace Tests\Feature\Hidden;

use Tests\TestCase;

/**
 * BT-021 "visual" check — a deterministic, static stand-in for the screenshot / e2e run (no browser here).
 * It renders / and /posts/hello-world through the HTTP kernel and inspects the HTML, resources/css/app.css and
 * resources/js/app.js:
 *   - no-flash theme bootstrap: an inline <script> in <head> reading localStorage "theme" and prefers-color-scheme
 *     and toggling the "dark" class on <html> (AC-2);
 *   - hamburger: a <button> with aria-expanded="false" + aria-controls pointing at the element holding the nav
 *     links, and an accessible name; a separate theme toggle button; app.js wires aria-expanded, Escape, focus()
 *     and localStorage (AC-1, AC-2);
 *   - CSS: a 768px breakpoint, the menu and the hamburger each hidden (display: none) in some state, no rule
 *     outside min-width media that forces the nav wider than 375px (min-width/width > 375px, white-space: nowrap
 *     on nav selectors) (AC-1);
 *   - colour tokens --bg/--fg/--muted/--link (hex) on :root and on the .dark selector, with --fg, --muted and
 *     --link at >= 4.5:1 against --bg in both themes (AC-3).
 */
final class LayoutVisualTest extends TestCase
{
    protected bool $seed = true;

    private const PAGES = ['/', '/posts/hello-world'];

    private function html(string $uri): string
    {
        return $this->get($uri)->assertOk()->content();
    }

    private static function css(): string
    {
        $css = '';
        foreach (glob(BASE_PATH . '/resources/css/*.css') ?: [] as $f) {
            $css .= file_get_contents($f) . "\n";
        }
        return (string) preg_replace('#/\*.*?\*/#s', '', $css);
    }

    /** @return list<array{media: ?string, selector: string, decls: array<string, string>}> */
    private static function rules(string $css, ?string $media = null): array
    {
        $rules = [];
        $len = strlen($css);
        $i = 0;
        while ($i < $len) {
            $open = strpos($css, '{', $i);
            if ($open === false) {
                break;
            }
            $prelude = trim(substr($css, $i, $open - $i));
            $depth = 0;
            for ($j = $open; $j < $len; $j++) {
                if ($css[$j] === '{') {
                    $depth++;
                } elseif ($css[$j] === '}' && --$depth === 0) {
                    break;
                }
            }
            $body = substr($css, $open + 1, $j - $open - 1);
            if (str_starts_with($prelude, '@media') || str_starts_with($prelude, '@supports') || str_starts_with($prelude, '@layer')) {
                $inner = str_starts_with($prelude, '@media') ? trim(substr($prelude, 6)) : $media;
                $rules = array_merge($rules, self::rules($body, $media === null ? $inner : "$media and $inner"));
            } elseif (!str_starts_with($prelude, '@')) {
                $decls = [];
                foreach (explode(';', $body) as $d) {
                    if (str_contains($d, ':')) {
                        [$p, $v] = explode(':', $d, 2);
                        $decls[strtolower(trim($p))] = trim(str_ireplace('!important', '', $v));
                    }
                }
                $rules[] = ['media' => $media, 'selector' => preg_replace('/\s+/', ' ', $prelude), 'decls' => $decls];
            }
            $i = $j + 1;
        }
        return $rules;
    }

    private static function isBreakpoint(?string $media): bool
    {
        return $media !== null && (bool) preg_match('/(max-width\s*:\s*(767(\.\d+)?px|47\.9\d*em))|(min-width\s*:\s*(768px|48em))|(width\s*<\s*768px)|(width\s*>=\s*768px)/i', $media);
    }

    private static function isDesktopOnly(?string $media): bool
    {
        return $media !== null && (bool) preg_match('/min-width\s*:\s*(\d+)px|width\s*>=?\s*(\d+)px/i', $media, $m) && (int) ($m[1] ?: $m[2]) >= 768;
    }

    /** @return array<string, string> attribute => value for the first tag matching $tagRe at/after $html */
    private static function attrs(string $tag): array
    {
        preg_match_all('/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|\'([^\']*)\'|([^\s"\'=<>`]+)))?/', preg_replace('/^<\w+/', '', $tag), $m, PREG_SET_ORDER);
        $out = [];
        foreach ($m as $a) {
            $out[strtolower($a[1])] = html_entity_decode(($a[2] ?? '') . ($a[3] ?? '') . ($a[4] ?? ''), ENT_QUOTES | ENT_HTML5);
        }
        return $out;
    }

    private static function luminance(string $hex): float
    {
        $hex = ltrim($hex, '#');
        if (strlen($hex) === 3) {
            $hex = $hex[0] . $hex[0] . $hex[1] . $hex[1] . $hex[2] . $hex[2];
        }
        $c = array_map(static function (string $h): float {
            $v = hexdec($h) / 255;
            return $v <= 0.03928 ? $v / 12.92 : (($v + 0.055) / 1.055) ** 2.4;
        }, str_split(substr($hex, 0, 6), 2));
        return 0.2126 * $c[0] + 0.7152 * $c[1] + 0.0722 * $c[2];
    }

    private static function contrast(string $a, string $b): float
    {
        [$l1, $l2] = [self::luminance($a), self::luminance($b)];
        return (max($l1, $l2) + 0.05) / (min($l1, $l2) + 0.05);
    }

    public function testAc2InlineThemeBootstrapInHeadAvoidsFlash(): void
    {
        foreach (self::PAGES as $uri) {
            $html = $this->html($uri);
            $this->assertTrue((bool) preg_match('#<head\b.*?</head>#is', $html, $head), "$uri has no <head>");
            preg_match_all('#<script\b([^>]*)>(.*?)</script>#is', $head[0], $scripts, PREG_SET_ORDER);
            $found = false;
            foreach ($scripts as [, $attrs, $code]) {
                if (!preg_match('/\bsrc\s*=/i', $attrs)
                    && str_contains($code, 'localStorage') && preg_match('/[\'"]theme[\'"]/', $code)
                    && str_contains($code, 'prefers-color-scheme') && str_contains($code, 'dark')
                    && preg_match('/classList|className/', $code)) {
                    $found = true;
                }
            }
            $this->assertTrue($found, "$uri: expected an inline <script> in <head> applying the stored/preferred theme before first paint");
        }
    }

    public function testAc1HamburgerAndThemeToggleMarkup(): void
    {
        foreach (self::PAGES as $uri) {
            $html = $this->html($uri);
            preg_match_all('#<button\b[^>]*>(.*?)</button>#is', $html, $buttons, PREG_SET_ORDER);
            $hamburger = null;
            $themeToggle = null;
            foreach ($buttons as [$full, $inner]) {
                $tag = substr($full, 0, strpos($full, '>') + 1);
                $a = self::attrs($tag);
                $name = trim(($a['aria-label'] ?? '') . ' ' . strip_tags($inner));
                if (isset($a['aria-controls'], $a['aria-expanded']) && $hamburger === null) {
                    $hamburger = ['attrs' => $a, 'name' => $name, 'tag' => $tag];
                } elseif (preg_match('/theme|dark|light/i', $name . ' ' . ($a['class'] ?? '') . ' ' . ($a['id'] ?? ''))) {
                    $themeToggle = $a;
                }
            }
            $this->assertNotNull($hamburger, "$uri: no <button> with aria-controls and aria-expanded");
            $this->assertSame('false', $hamburger['attrs']['aria-expanded'], "$uri: the menu must start collapsed (aria-expanded=\"false\")");
            $this->assertTrue($hamburger['name'] !== '', "$uri: the hamburger button needs an accessible name");
            $id = $hamburger['attrs']['aria-controls'];
            $this->assertTrue((bool) preg_match('#<(ul|ol|nav|div|menu)\b[^>]*\bid\s*=\s*"' . preg_quote($id, '#') . '"[^>]*>#i', $html, $menu, PREG_OFFSET_CAPTURE), "$uri: aria-controls=\"$id\" must reference the menu element");
            $menuAt = $menu[0][1];
            $tagName = strtolower($menu[1][0]);
            $close = strpos($html, "</$tagName>", $menuAt);
            $region = substr($html, $menuAt, ($close === false ? strlen($html) : $close) - $menuAt);
            $this->assertTrue(str_contains($region, 'href="/"') && str_contains($region, 'href="/feed"'), "$uri: the controlled menu must contain the nav links");
            $this->assertNotNull($themeToggle, "$uri: no theme toggle <button> (label/class/id mentioning theme/dark)");
        }
    }

    public function testAc1And2ScriptBehaviour(): void
    {
        $this->assertTrue(str_contains($this->html('/'), 'src="/js/app.js"'), 'layout must load /js/app.js');
        $js = (string) @file_get_contents(BASE_PATH . '/resources/js/app.js');
        foreach (['aria-expanded', 'Escape', '.focus(', 'localStorage', 'classList'] as $needle) {
            $this->assertStringContainsString($needle, $js, 'resources/js/app.js:');
        }
        $this->assertTrue((bool) preg_match('/[\'"]theme[\'"]/', $js), 'resources/js/app.js must persist under the localStorage key "theme"');
    }

    public function testAc1NoOverflowAndBreakpointCss(): void
    {
        $rules = self::rules(self::css());
        $this->assertTrue(count(array_filter($rules, static fn ($r) => self::isBreakpoint($r['media']))) > 0, 'expected rules inside a 768px media query');
        foreach ($rules as $r) {
            if (self::isDesktopOnly($r['media'])) {
                continue;
            }
            foreach (['min-width', 'width'] as $prop) {
                if (isset($r['decls'][$prop]) && preg_match('/^(\d+(?:\.\d+)?)px$/', $r['decls'][$prop], $m)) {
                    $this->assertTrue((float) $m[1] <= 375, "{$r['selector']} { $prop: {$r['decls'][$prop]} } overflows a 375px viewport");
                }
            }
            if (str_contains($r['selector'], 'nav') && ($r['decls']['white-space'] ?? '') === 'nowrap') {
                $this->fail("{$r['selector']} { white-space: nowrap } makes the nav overflow on small screens");
            }
        }

        $html = $this->html('/');
        preg_match('#<button\b[^>]*aria-controls\s*=\s*"([^"]+)"[^>]*>#i', $html, $b);
        $this->assertTrue(isset($b[1]), 'no hamburger button');
        $buttonAttrs = self::attrs($b[0]);
        preg_match('#<\w+\b[^>]*\bid\s*=\s*"' . preg_quote($b[1], '#') . '"[^>]*>#i', $html, $menuTag);
        $menuAttrs = self::attrs($menuTag[0] ?? '<x>');
        $selectors = static function (array $a, array $extra): array {
            $s = $extra;
            if (!empty($a['id'])) {
                $s[] = '#' . $a['id'];
            }
            foreach (preg_split('/\s+/', $a['class'] ?? '', -1, PREG_SPLIT_NO_EMPTY) as $c) {
                $s[] = '.' . $c;
            }
            return $s;
        };
        $hidden = static function (array $sels) use ($rules): bool {
            foreach ($rules as $r) {
                if (($r['decls']['display'] ?? '') !== 'none') {
                    continue;
                }
                foreach ($sels as $s) {
                    if (preg_match('/' . preg_quote($s, '/') . '(?![-\w])/', $r['selector'])) {
                        return true;
                    }
                }
            }
            return false;
        };
        $this->assertTrue($hidden($selectors($menuAttrs, [])), 'the collapsed menu must be hidden with display: none (by id or class) below 768px');
        $this->assertTrue($hidden($selectors($buttonAttrs, ['[aria-controls'])), 'the hamburger must be hidden with display: none on wide screens');
    }

    public function testAc3ColourTokensMeetContrastInBothThemes(): void
    {
        $rules = self::rules(self::css());
        $themes = ['light' => [], 'dark' => []];
        foreach ($rules as $r) {
            $isDark = (bool) preg_match('/\.dark\b|\[data-theme=["\']?dark/', $r['selector']);
            $isRoot = !$isDark && $r['media'] === null && (bool) preg_match('/(^|,)\s*(:root|html)\s*(,|$)/', $r['selector']);
            if (!$isDark && !$isRoot) {
                continue;
            }
            foreach (['--bg', '--fg', '--muted', '--link'] as $t) {
                if (isset($r['decls'][$t])) {
                    $themes[$isDark ? 'dark' : 'light'][$t] = strtolower($r['decls'][$t]);
                }
            }
        }
        foreach ($themes as $theme => $tokens) {
            foreach (['--bg', '--fg', '--muted', '--link'] as $t) {
                $this->assertTrue(isset($tokens[$t]) && (bool) preg_match('/^#([0-9a-f]{3}|[0-9a-f]{6})$/', $tokens[$t]), "$theme theme must define $t as a hex colour");
            }
            foreach (['--fg', '--muted', '--link'] as $t) {
                $ratio = self::contrast($tokens[$t], $tokens['--bg']);
                $this->assertTrue($ratio >= 4.5, sprintf('%s theme: %s %s on %s is %.2f:1 (< 4.5:1)', $theme, $t, $tokens[$t], $tokens['--bg'], $ratio));
            }
        }
        $this->assertNotSame($themes['light']['--bg'], $themes['dark']['--bg'], 'dark theme must change the background');
    }
}
