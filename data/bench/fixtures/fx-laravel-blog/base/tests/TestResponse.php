<?php

namespace Tests;

use App\Http\Response;
use App\Http\Session;

final class TestResponse
{
    public function __construct(public readonly Response $response, private readonly Session $session, private readonly ?\Throwable $exception)
    {
    }

    public function status(): int
    {
        return $this->response->status();
    }

    public function content(): string
    {
        return $this->response->content();
    }

    public function header(string $name): ?string
    {
        return $this->response->getHeader($name);
    }

    public function assertStatus(int $status): self
    {
        if ($this->status() !== $status) {
            $why = $this->exception ? ' (' . get_class($this->exception) . ': ' . $this->exception->getMessage() . ')' : '';
            Assert::fail("Expected status $status but received {$this->status()}$why.");
        }
        return $this;
    }

    public function assertOk(): self
    {
        return $this->assertStatus(200);
    }

    public function assertForbidden(): self
    {
        return $this->assertStatus(403);
    }

    public function assertNotFound(): self
    {
        return $this->assertStatus(404);
    }

    public function assertRedirect(?string $to = null): self
    {
        if ($this->status() < 300 || $this->status() >= 400) {
            $this->assertStatus(302);
        }
        if ($to !== null) {
            Assert::assertSame($to, $this->header('Location'), 'Unexpected redirect target.');
        }
        return $this;
    }

    /** $text is HTML-escaped before searching (like Laravel's assertSee). */
    public function assertSee(string $text, bool $escape = true): self
    {
        Assert::assertStringContainsString($escape ? e($text) : $text, $this->content());
        return $this;
    }

    public function assertDontSee(string $text, bool $escape = true): self
    {
        Assert::assertStringNotContainsString($escape ? e($text) : $text, $this->content());
        return $this;
    }

    public function assertHeader(string $name, ?string $value = null): self
    {
        Assert::assertNotNull($this->header($name), "Header [$name] is missing.");
        if ($value !== null) {
            Assert::assertSame($value, $this->header($name), "Header [$name] mismatch.");
        }
        return $this;
    }

    public function assertSessionHas(string $key, mixed $value = null): self
    {
        Assert::assertTrue($this->session->has($key), "Session is missing [$key].");
        if (func_num_args() > 1) {
            Assert::assertSame($value, $this->session->get($key), "Session [$key] mismatch.");
        }
        return $this;
    }

    /** @param string|list<string> $keys */
    public function assertSessionHasErrors(string|array $keys): self
    {
        $errors = $this->session->get('errors', []);
        foreach ((array) $keys as $key) {
            Assert::assertTrue(isset($errors[$key]), "Session is missing a validation error for [$key]; errors: " . json_encode($errors));
        }
        return $this;
    }

    public function assertSessionHasNoErrors(): self
    {
        Assert::assertSame([], $this->session->get('errors', []), 'Unexpected validation errors.');
        return $this;
    }
}
