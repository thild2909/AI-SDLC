<?php

namespace App\Support;

/** `SomeEvent::dispatch(...$args)` */
trait Dispatchable
{
    public static function dispatch(mixed ...$arguments): void
    {
        Event::dispatch(new static(...$arguments));
    }
}
