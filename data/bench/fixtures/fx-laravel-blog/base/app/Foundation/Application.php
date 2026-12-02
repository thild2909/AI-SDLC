<?php

namespace App\Foundation;

use App\Http\Kernel;
use App\Http\Request;
use App\Http\Response;
use App\Routing\Router;

final class Application
{
    private static ?Application $instance = null;

    public readonly Router $router;
    private ?Request $request = null;
    /** the last exception rendered as a 500 (handy in tests) */
    public ?\Throwable $lastException = null;

    public function __construct(public readonly string $basePath)
    {
        self::$instance = $this;
        $this->router = new Router();
        $this->loadRoutes();
    }

    public static function hasInstance(): bool
    {
        return self::$instance !== null;
    }

    public static function getInstance(): self
    {
        return self::$instance ?? throw new \LogicException('Application is not bootstrapped');
    }

    private function loadRoutes(): void
    {
        $router = $this->router;
        require $this->basePath . '/routes/web.php';
    }

    public function request(): ?Request
    {
        return $this->request;
    }

    public function handle(Request $request): Response
    {
        $previous = $this->request;
        $this->request = $request;
        try {
            return (new Kernel($this))->handle($request);
        } finally {
            $this->request = $previous;
        }
    }

    public function path(string $relative = ''): string
    {
        return $this->basePath . ($relative === '' ? '' : '/' . ltrim($relative, '/'));
    }
}
