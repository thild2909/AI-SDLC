<?php

namespace Tests\Feature;

use App\Database\DB;
use App\Models\User;
use Tests\TestCase;

final class TagTest extends TestCase
{
    protected bool $seed = true;

    private function writer(): User
    {
        return User::query()->where('email', 'author@example.com')->first();
    }

    public function testPostWithTagsShowsChipsAndTagPage(): void
    {
        $this->actingAs($this->writer())
            ->post('/posts', ['title' => 'Tags Demo', 'body' => 'x', 'published_at' => '2026-01-01 00:00:00', 'tags' => 'laravel, php'])
            ->assertRedirect('/posts/tags-demo');
        $this->get('/posts/tags-demo')->assertSee('href="/tags/laravel"', false)->assertSee('href="/tags/php"', false);
        $this->get('/tags/laravel')->assertOk()->assertSee('Tags Demo');
    }

    public function testMoreThanFiveTagsIsAValidationError(): void
    {
        $this->actingAs($this->writer())
            ->post('/posts', ['title' => 'Too many', 'body' => 'x', 'tags' => 'a, b, c, d, e, f'], ['Referer' => '/posts/create'])
            ->assertRedirect('/posts/create')
            ->assertSessionHasErrors('tags');
        $this->assertSame(0, (int) DB::scalar('SELECT count(*) FROM tags'));
    }
}
