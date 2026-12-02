<?php

namespace App\Routing;

use App\Exceptions\HttpException;

final class Router
{
    /** @var list<Route> */
    private array $routes = [];
    /** @var list<array{prefix?: string, middleware?: string|list<string>}> */
    private array $groups = [];

    /** @param array{0: class-string, 1: string}|\Closure $action */
    public function get(string $uri, array|\Closure $action): Route
    {
        return $this->add('GET', $uri, $action);
    }

    public function post(string $uri, array|\Closure $action): Route
    {
        return $this->add('POST', $uri, $action);
    }

    public function put(string $uri, array|\Closure $action): Route
    {
        return $this->add('PUT', $uri, $action);
    }

    public function patch(string $uri, array|\Closure $action): Route
    {
        return $this->add('PATCH', $uri, $action);
    }

    public function delete(string $uri, array|\Closure $action): Route
    {
        return $this->add('DELETE', $uri, $action);
    }

    /** @param array{prefix?: string, middleware?: string|list<string>} $attributes */
    public function group(array $attributes, \Closure $routes): void
    {
        $this->groups[] = $attributes;
        try {
            $routes($this);
        } finally {
            array_pop($this->groups);
        }
    }

    private function add(string $method, string $uri, array|\Closure $action): Route
    {
        $prefix = '';
        $middleware = [];
        foreach ($this->groups as $g) {
            $prefix .= '/' . trim($g['prefix'] ?? '', '/');
            $middleware = array_merge($middleware, (array) ($g['middleware'] ?? []));
        }
        $full = '/' . trim(preg_replace('#/+#', '/', $prefix . '/' . trim($uri, '/')), '/');
        $route = (new Route($method, $full, $action))->middleware($middleware);
        $this->routes[] = $route;
        return $route;
    }

    /** @return array{0: Route, 1: array<string, string>} */
    public function match(string $method, string $path): array
    {
        $method = $method === 'HEAD' ? 'GET' : $method;
        $allowed = false;
        foreach ($this->routes as $route) {
            $params = $route->matches($path);
            if ($params === null) {
                continue;
            }
            if ($route->method === $method) {
                return [$route, $params];
            }
            $allowed = true;
        }
        throw new HttpException($allowed ? 405 : 404);
    }

    /** @return list<Route> */
    public function routes(): array
    {
        return $this->routes;
    }
}
