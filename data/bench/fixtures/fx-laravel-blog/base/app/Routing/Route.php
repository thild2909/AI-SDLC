<?php

namespace App\Routing;

use App\Http\Request;
use App\Http\Response;

final class Route
{
    /** @var list<string> */
    public array $middleware = [];
    public ?string $name = null;
    private string $regex;

    /** @param array{0: class-string, 1: string}|\Closure $action */
    public function __construct(public readonly string $method, public readonly string $uri, private readonly array|\Closure $action)
    {
        $pattern = preg_replace('#\\\{([a-zA-Z_]+)\\\}#', '(?P<$1>[^/]+)', preg_quote($this->uri, '#'));
        $this->regex = '#^' . $pattern . '$#';
    }

    /** @param string|list<string> $middleware */
    public function middleware(string|array $middleware): self
    {
        $this->middleware = array_merge($this->middleware, (array) $middleware);
        return $this;
    }

    public function name(string $name): self
    {
        $this->name = $name;
        return $this;
    }

    /** @return array<string, string>|null */
    public function matches(string $path): ?array
    {
        if (!preg_match($this->regex, $path, $m)) {
            return null;
        }
        return array_map('rawurldecode', array_filter($m, 'is_string', ARRAY_FILTER_USE_KEY));
    }

    /** Controllers are called as $controller->method(Request $request, ...route parameters in order). */
    public function run(Request $request): Response
    {
        preg_match_all('#\{([a-zA-Z_]+)\}#', $this->uri, $names);
        $args = array_map(static fn (string $n) => $request->route($n), $names[1]);
        if ($this->action instanceof \Closure) {
            $result = ($this->action)($request, ...$args);
        } else {
            [$class, $method] = $this->action;
            $result = (new $class())->{$method}($request, ...$args);
        }
        return $result instanceof Response ? $result : new Response((string) $result);
    }
}
