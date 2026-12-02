<?php

namespace App\Support;

/** now() reads this clock; tests may freeze it. */
final class Clock
{
    private static ?int $frozen = null;

    public static function freeze(?int $timestamp): void
    {
        self::$frozen = $timestamp;
    }

    public static function timestamp(): int
    {
        return self::$frozen ?? time();
    }
}
