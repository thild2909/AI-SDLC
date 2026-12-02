<?php

namespace App\Support;

/**
 * Comment Markdown (a small subset: *em* / _em_, **strong**, `inline code`, [links](url), "- " / "* " and "1. "
 * lists, blank-line paragraphs) rendered SAFELY (PT-2026-014):
 *   - raw HTML is never passed through: all text is HTML-escaped before Markdown markup is added
 *     (the equivalent of league/commonmark 'html_input' => 'escape');
 *   - only http(s), mailto and relative link targets are kept ('allow_unsafe_links' => false); other links
 *     degrade to their text;
 *   - links get rel="nofollow ugc noopener".
 */
final class Markdown
{
    public const OPTIONS = ['html_input' => 'escape', 'allow_unsafe_links' => false];
    public const LINK_REL = 'nofollow ugc noopener';

    public static function toHtml(string $markdown): HtmlString
    {
        $markdown = str_replace(["\r\n", "\r"], "\n", $markdown);
        // control characters (incl. NUL, used for placeholders below) have no place in a comment
        $markdown = trim((string) preg_replace('/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/', '', $markdown));
        if ($markdown === '') {
            return new HtmlString('');
        }
        $html = [];
        foreach (preg_split('/\n{2,}/', $markdown) as $block) {
            $lines = explode("\n", $block);
            if (self::all($lines, '/^\s*[-*]\s+/')) {
                $html[] = '<ul>' . implode('', array_map(static fn ($l) => '<li>' . self::inline(preg_replace('/^\s*[-*]\s+/', '', $l)) . '</li>', $lines)) . '</ul>';
            } elseif (self::all($lines, '/^\s*\d+\.\s+/')) {
                $html[] = '<ol>' . implode('', array_map(static fn ($l) => '<li>' . self::inline(preg_replace('/^\s*\d+\.\s+/', '', $l)) . '</li>', $lines)) . '</ol>';
            } else {
                $html[] = '<p>' . implode("<br>\n", array_map(self::inline(...), $lines)) . '</p>';
            }
        }
        return new HtmlString(implode("\n", $html));
    }

    public static function isSafeUrl(string $url): bool
    {
        $normalised = strtolower((string) preg_replace('/[\x00-\x20\x7F]+/', '', html_entity_decode($url, ENT_QUOTES | ENT_HTML5, 'UTF-8')));
        if (!preg_match('/^([^\/?#]*?):/', $normalised, $m)) {
            return true; // relative
        }
        return in_array($m[1], ['http', 'https', 'mailto'], true);
    }

    /** @param list<string> $lines */
    private static function all(array $lines, string $pattern): bool
    {
        foreach ($lines as $line) {
            if (!preg_match($pattern, $line)) {
                return false;
            }
        }
        return true;
    }

    private static function inline(string $text): string
    {
        $tokens = [];
        $hold = static function (string $html) use (&$tokens): string {
            $tokens[] = $html;
            return "\x00" . (count($tokens) - 1) . "\x00";
        };
        // 1. code spans: content is literal
        $text = (string) preg_replace_callback('/`([^`\n]+)`/', static fn ($m) => $hold('<code>' . e($m[1]) . '</code>'), $text);
        // 2. links: the label keeps emphasis, the target must be safe
        $text = (string) preg_replace_callback('/\[([^\]\n]+)\]\(([^)\s]+)\)/', static function ($m) use ($hold): string {
            $label = self::emphasis(e($m[1]));
            if (!self::isSafeUrl($m[2])) {
                return $hold($label);
            }
            return $hold('<a href="' . e($m[2]) . '" rel="' . self::LINK_REL . '">' . $label . '</a>');
        }, $text);
        // 3. everything else is text
        $html = self::emphasis(e($text));
        // 4. put the held fragments back (a link label may itself contain a held code span)
        for ($i = 0; $i < 3 && str_contains($html, "\x00"); $i++) {
            $html = (string) preg_replace_callback('/\x00(\d+)\x00/', static fn ($m) => $tokens[(int) $m[1]] ?? '', $html);
        }
        return $html;
    }

    /** Runs on already-escaped text, so the only markup it can produce is <strong> / <em>. */
    private static function emphasis(string $escaped): string
    {
        $escaped = (string) preg_replace('/\*\*(?!\s)(.+?)(?<!\s)\*\*/', '<strong>$1</strong>', $escaped);
        $escaped = (string) preg_replace('/(?<![*\w])\*(?![\s*])(.+?)(?<![\s*])\*(?![*\w])/', '<em>$1</em>', $escaped);
        return (string) preg_replace('/(?<![_\w])_(?![\s_])(.+?)(?<![\s_])_(?![_\w])/', '<em>$1</em>', $escaped);
    }
}
