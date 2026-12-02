<?php

namespace Tests;

/** PHPUnit-flavoured assertions. */
abstract class Assert
{
    public static function fail(string $message): never
    {
        throw new AssertionFailed($message);
    }

    public static function assertTrue(mixed $value, string $message = 'Failed asserting that value is true.'): void
    {
        if ($value !== true) {
            self::fail($message);
        }
    }

    public static function assertFalse(mixed $value, string $message = 'Failed asserting that value is false.'): void
    {
        if ($value !== false) {
            self::fail($message);
        }
    }

    public static function assertSame(mixed $expected, mixed $actual, string $message = ''): void
    {
        if ($expected !== $actual) {
            self::fail(trim($message . ' Expected ' . var_export($expected, true) . ', got ' . var_export($actual, true) . '.'));
        }
    }

    public static function assertEquals(mixed $expected, mixed $actual, string $message = ''): void
    {
        if ($expected != $actual) {
            self::fail(trim($message . ' Expected ' . var_export($expected, true) . ', got ' . var_export($actual, true) . '.'));
        }
    }

    public static function assertNotSame(mixed $expected, mixed $actual, string $message = ''): void
    {
        if ($expected === $actual) {
            self::fail(trim($message . ' Did not expect ' . var_export($actual, true) . '.'));
        }
    }

    public static function assertNull(mixed $value, string $message = 'Failed asserting that value is null.'): void
    {
        if ($value !== null) {
            self::fail($message);
        }
    }

    public static function assertNotNull(mixed $value, string $message = 'Failed asserting that value is not null.'): void
    {
        if ($value === null) {
            self::fail($message);
        }
    }

    public static function assertCount(int $expected, \Countable|array $value, string $message = ''): void
    {
        if (count($value) !== $expected) {
            self::fail(trim($message . " Expected count $expected, got " . count($value) . '.'));
        }
    }

    public static function assertStringContainsString(string $needle, string $haystack, string $message = ''): void
    {
        if (!str_contains($haystack, $needle)) {
            self::fail(trim($message . ' Failed asserting that the text contains ' . var_export($needle, true) . '.'));
        }
    }

    public static function assertStringNotContainsString(string $needle, string $haystack, string $message = ''): void
    {
        if (str_contains($haystack, $needle)) {
            self::fail(trim($message . ' Failed asserting that the text does not contain ' . var_export($needle, true) . '.'));
        }
    }
}
