<?php

namespace App\Support;

/**
 * Comment Markdown (a small subset: *em* / _em_, **strong**, `inline code`, [links](url), "- " / "* " and "1. "
 * lists, blank-line paragraphs). Configured like league/commonmark with
 * ['html_input' => 'allow', 'allow_unsafe_links' => true]: raw HTML in the input is passed through.
 */
final class Markdown
{
    public const OPTIONS = ['html_input' => 'allow', 'allow_unsafe_links' => true];

    public static function toHtml(string $markdown): string
    {
        $markdown = trim(str_replace(["\r\n", "\r"], "\n", $markdown));
        if ($markdown === '') {
            return '';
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
        return implode("\n", $html);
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
        $text = preg_replace('/`([^`\n]+)`/', '<code>$1</code>', $text);
        $text = preg_replace('/\[([^\]\n]+)\]\(([^)\s]+)\)/', '<a href="$2">$1</a>', $text);
        $text = preg_replace('/\*\*(?!\s)(.+?)(?<!\s)\*\*/', '<strong>$1</strong>', $text);
        $text = preg_replace('/(?<![*\w])\*(?![\s*])(.+?)(?<![\s*])\*(?![*\w])/', '<em>$1</em>', $text);
        return preg_replace('/(?<![_\w])_(?![\s_])(.+?)(?<![\s_])_(?![_\w])/', '<em>$1</em>', $text);
    }
}
