<?php

namespace App\Support;

final class Str
{
    public static function slug(string $title, string $separator = '-'): string
    {
        $ascii = iconv('UTF-8', 'ASCII//TRANSLIT//IGNORE', $title);
        $slug = strtolower((string) ($ascii === false ? $title : $ascii));
        $slug = preg_replace('/[^a-z0-9]+/', $separator, $slug) ?? '';
        return trim($slug, $separator);
    }

    public static function limit(string $value, int $limit = 100, string $end = '...'): string
    {
        return mb_strlen($value) <= $limit ? $value : rtrim(mb_substr($value, 0, $limit)) . $end;
    }
}
