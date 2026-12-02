<?php

namespace App\Http\Controllers;

use App\Support\Gate;

abstract class Controller
{
    /** @throws \App\Exceptions\AuthorizationException (→ 403) */
    protected function authorize(string $ability, object|string $target): void
    {
        Gate::authorize($ability, $target);
    }
}
