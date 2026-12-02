<?php

namespace App\Http\Middleware;

use App\Http\Request;
use App\Http\Response;

/** Adds the Content-Security-Policy header to HTML responses (PT-2026-014). */
final class ContentSecurityPolicy
{
    public const POLICY = "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'";

    public function handle(Request $request, \Closure $next): Response
    {
        $response = $next($request);
        if (str_starts_with((string) $response->getHeader('Content-Type'), 'text/html')) {
            $response->header('Content-Security-Policy', self::POLICY);
        }
        return $response;
    }
}
