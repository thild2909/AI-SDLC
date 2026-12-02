<?php

namespace Tests\Feature;

use App\Models\Post;
use App\Models\User;
use Tests\TestCase;

final class PostTest extends TestCase
{
    protected bool $seed = true;

    public function testHomepageListsPublishedPostsNewestFirst(): void
    {
        $html = $this->get('/')->assertOk()->assertSee('Second Post')->assertSee('Hello World')->assertDontSee('Draft Ideas')->content();
        $this->assertTrue(strpos($html, 'Second Post') < strpos($html, 'Hello World'), 'newest post must come first');
    }

    public function testPostPageShowsBodyAndComments(): void
    {
        $this->get('/posts/hello-world')->assertOk()->assertSee('This is the very first post.')->assertSee('Great first post!');
    }

    public function testDraftsAreHiddenFromGuests(): void
    {
        $this->get('/posts/draft-ideas')->assertNotFound();
        $this->get('/posts/does-not-exist')->assertNotFound();
    }

    public function testAuthorCanCreateAPost(): void
    {
        $author = User::query()->where('email', 'author@example.com')->first();
        $this->actingAs($author)
            ->post('/posts', ['title' => 'Fresh Ideas', 'body' => 'Some text', 'published_at' => '2026-01-01 00:00:00'])
            ->assertRedirect('/posts/fresh-ideas')
            ->assertSessionHas('status', 'Post created.');
        $this->assertSame('Fresh Ideas', Post::query()->where('slug', 'fresh-ideas')->first()?->title);
    }

    public function testValidationErrorsRedirectBack(): void
    {
        $author = User::query()->where('email', 'author@example.com')->first();
        $this->actingAs($author)
            ->post('/posts', ['title' => '', 'body' => 'x'], ['Referer' => '/posts/create'])
            ->assertRedirect('/posts/create')
            ->assertSessionHasErrors('title');
    }

    public function testReadersAndGuestsCannotCreatePosts(): void
    {
        $this->post('/posts', ['title' => 'Nope', 'body' => 'x'])->assertForbidden();
        $reader = User::query()->where('email', 'reader@example.com')->first();
        $this->actingAs($reader)->post('/posts', ['title' => 'Nope', 'body' => 'x'])->assertForbidden();
        $this->assertNull(Post::query()->where('slug', 'nope')->first());
    }

    public function testPostRequiresCsrfToken(): void
    {
        $author = User::query()->where('email', 'author@example.com')->first();
        $this->actingAs($author)->post('/posts', ['title' => 'X', 'body' => 'y', '_token' => 'wrong'])->assertStatus(419);
    }

    public function testUpdatingATitleKeepsTheSlug(): void
    {
        $author = User::query()->where('email', 'author@example.com')->first();
        $this->actingAs($author)
            ->put('/posts/hello-world', ['title' => 'Hello, Brave New World', 'body' => 'Edited'])
            ->assertRedirect('/posts/hello-world');
        $this->get('/posts/hello-world')->assertOk()->assertSee('Hello, Brave New World');
    }

    public function testEditorCanDeleteAPost(): void
    {
        $editor = User::query()->where('email', 'editor@example.com')->first();
        $this->actingAs($editor)->delete('/posts/second-post')->assertRedirect('/');
        $this->get('/')->assertDontSee('Second Post');
    }

    public function testAuthorsCannotDeletePosts(): void
    {
        $author = User::query()->where('email', 'author@example.com')->first();
        $this->actingAs($author)->delete('/posts/hello-world')->assertForbidden();
    }

    public function testAdminPostsIsForEditorsOnly(): void
    {
        $this->get('/admin/posts')->assertForbidden();
        $this->actingAs(User::query()->where('email', 'author@example.com')->first())->get('/admin/posts')->assertForbidden();
        $this->actingAs(User::query()->where('email', 'editor@example.com')->first())->get('/admin/posts')->assertOk()->assertSee('Draft Ideas');
    }
}
