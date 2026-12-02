<?php

namespace App\Http\Middleware;

use App\Exceptions\AuthorizationException;
use App\Http\Request;
use App\Http\Response;

/** There is no login page in this fixture: unauthenticated requests to protected routes get a 403. */
final class Authenticate
{
    public function handle(Request $request, \Closure $next): Response
    {
        if ($request->user() === null) {
            throw new AuthorizationException('Unauthenticated.');
        }
        return $next($request);
    }
}
