<?php

namespace App\Http;

use App\Exceptions\Handler;
use App\Foundation\Application;

/**
 * HTTP kernel: global middleware wrap every request; route middleware are referenced by alias in routes/web.php
 * (e.g. ->middleware('auth') or ->middleware('role:editor')).
 */
class Kernel
{
    /** @var list<class-string> global middleware, outermost first */
    protected array $middleware = [
        \App\Http\Middleware\VerifyCsrfToken::class,
    ];

    /** @var array<string, class-string> */
    protected array $routeMiddleware = [
        'auth' => \App\Http\Middleware\Authenticate::class,
        'role' => \App\Http\Middleware\RequireRole::class,
    ];

    public function __construct(private readonly Application $app)
    {
    }

    public function handle(Request $request): Response
    {
        try {
            return $this->pipeline($this->middleware, $request, fn (Request $r): Response => $this->dispatch($r));
        } catch (\Throwable $e) {
            return Handler::render($e, $request, $this->app);
        } finally {
            // like Laravel's StartSession: data flashed during this request survives exactly one more request
            $request->session()->ageFlashData();
        }
    }

    private function dispatch(Request $request): Response
    {
        try {
            [$route, $params] = $this->app->router->match($request->method(), $request->path());
            $request->setRouteParams($params);
            $stack = [];
            foreach ($route->middleware as $alias) {
                [$name, $args] = array_pad(explode(':', $alias, 2), 2, null);
                $class = $this->routeMiddleware[$name] ?? throw new \LogicException("Unknown middleware [$name]");
                $stack[] = [$class, $args === null ? [] : explode(',', $args)];
            }
            return $this->pipeline($stack, $request, fn (Request $r): Response => $route->run($r));
        } catch (\Throwable $e) {
            return Handler::render($e, $request, $this->app);
        }
    }

    /** @param list<class-string|array{0: class-string, 1: list<string>}> $stack */
    private function pipeline(array $stack, Request $request, \Closure $core): Response
    {
        $next = $core;
        foreach (array_reverse($stack) as $entry) {
            [$class, $args] = is_array($entry) ? $entry : [$entry, []];
            $next = static fn (Request $r): Response => (new $class())->handle($r, $next, ...$args);
        }
        return $next($request);
    }
}
