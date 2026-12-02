<?php

namespace App\Support;

/** Minimal event dispatcher with Event::fake() for tests (like Illuminate\Support\Facades\Event). */
final class Event
{
    /** @var array<class-string, list<callable>> */
    private static array $listeners = [];
    /** @var list<object>|null */
    private static ?array $faked = null;
    /** @var list<object> */
    private static array $log = [];

    public static function listen(string $event, callable $listener): void
    {
        self::$listeners[$event][] = $listener;
    }

    public static function dispatch(object $event): void
    {
        self::$log[] = $event;
        if (self::$faked !== null) {
            self::$faked[] = $event;
            return;
        }
        foreach (self::$listeners[$event::class] ?? [] as $listener) {
            $listener($event);
        }
    }

    /** Record events instead of calling listeners. */
    public static function fake(): void
    {
        self::$faked = [];
    }

    public static function reset(): void
    {
        self::$faked = null;
        self::$log = [];
    }

    /** @return list<object> events of $class dispatched since the last reset() */
    public static function dispatched(string $class): array
    {
        return array_values(array_filter(self::$log, static fn (object $e) => $e instanceof $class));
    }
}
