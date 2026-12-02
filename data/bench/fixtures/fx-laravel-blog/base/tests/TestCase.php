<?php

namespace Tests;

use App\Database\DB;
use App\Database\Migrator;
use App\Http\Request;
use App\Http\Session;
use App\Models\User;
use App\Support\Clock;
use App\Support\Event;
use Database\Seeders\DatabaseSeeder;

/**
 * Feature-test base: every test gets a fresh in-memory SQLite database with all migrations run (and the
 * DatabaseSeeder when $seed = true), plus a cookie-jar-like session shared by the requests of the test.
 * Public methods named test* are run by tests/run.php.
 */
abstract class TestCase extends Assert
{
    protected bool $seed = false;
    protected Session $session;

    public function setUp(): void
    {
        DB::connect(':memory:');
        Event::reset();
        Clock::freeze(null);
        (new Migrator())->run();
        if ($this->seed) {
            (new DatabaseSeeder())->run();
        }
        $this->session = new Session();
    }

    public function tearDown(): void
    {
        DB::disconnect();
        Clock::freeze(null);
    }

    protected function actingAs(User $user): static
    {
        $this->session->put('user_id', $user->id);
        return $this;
    }

    protected function logout(): static
    {
        $this->session->forget('user_id');
        return $this;
    }

    /** @param array<string, string> $headers */
    protected function get(string $uri, array $headers = []): TestResponse
    {
        return $this->call('GET', $uri, [], $headers);
    }

    /** Form POST; the session's CSRF token is added unless $data already has a _token. */
    protected function post(string $uri, array $data = [], array $headers = []): TestResponse
    {
        return $this->call('POST', $uri, $data + ['_token' => $this->session->token()], $headers);
    }

    protected function put(string $uri, array $data = [], array $headers = []): TestResponse
    {
        return $this->post($uri, ['_method' => 'PUT'] + $data, $headers);
    }

    protected function patch(string $uri, array $data = [], array $headers = []): TestResponse
    {
        return $this->post($uri, ['_method' => 'PATCH'] + $data, $headers);
    }

    protected function delete(string $uri, array $data = [], array $headers = []): TestResponse
    {
        return $this->post($uri, ['_method' => 'DELETE'] + $data, $headers);
    }

    protected function call(string $method, string $uri, array $data = [], array $headers = []): TestResponse
    {
        $app = app();
        $app->lastException = null;
        $response = $app->handle(Request::create($method, $uri, $data, $headers, $this->session));
        return new TestResponse($response, $this->session, $app->lastException);
    }

    protected function followRedirects(TestResponse $response): TestResponse
    {
        for ($i = 0; $i < 5 && $response->status() >= 300 && $response->status() < 400; $i++) {
            $location = (string) $response->header('Location');
            $response = $this->get(explode('#', $location, 2)[0]);
        }
        return $response;
    }

    protected function editor(): User
    {
        return User::create(['name' => 'Ed Editor', 'email' => 'ed' . bin2hex(random_bytes(3)) . '@example.com', 'role' => 'editor']);
    }

    protected function author(): User
    {
        return User::create(['name' => 'Au Thor', 'email' => 'au' . bin2hex(random_bytes(3)) . '@example.com', 'role' => 'author']);
    }

    protected function reader(): User
    {
        return User::create(['name' => 'Re Ader', 'email' => 're' . bin2hex(random_bytes(3)) . '@example.com', 'role' => 'reader']);
    }
}
