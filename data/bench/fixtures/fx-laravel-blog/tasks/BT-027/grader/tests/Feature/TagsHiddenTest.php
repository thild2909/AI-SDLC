<?php

namespace Tests\Feature\Hidden;

use App\Database\DB;
use App\Database\Schema;
use App\Models\User;
use Tests\TestCase;

/** BT-027 hidden acceptance tests: post tags (AC-1, AC-2) + schema, reuse, editing and pagination. */
final class TagsHiddenTest extends TestCase
{
    protected bool $seed = true;

    private function editorUser(): User
    {
        return User::query()->where('email', 'editor@example.com')->first();
    }

    private function store(string $title, string $tags): \Tests\TestResponse
    {
        return $this->actingAs($this->editorUser())->post('/posts', [
            'title' => $title, 'body' => "Body of $title", 'published_at' => '2026-01-05 00:00:00', 'tags' => $tags,
        ], ['Referer' => '/posts/create']);
    }

    private static function slugOf(string $title): string
    {
        return strtolower(trim((string) preg_replace('/[^A-Za-z0-9]+/', '-', $title), '-'));
    }

    public function testSchemaHasTagsWithUniqueSlugAndPivot(): void
    {
        $this->assertTrue(Schema::hasTable('tags'), 'tags table');
        $this->assertTrue(Schema::hasColumn('tags', 'name') && Schema::hasColumn('tags', 'slug'), 'tags.name / tags.slug');
        $this->assertTrue(Schema::hasTable('post_tag'), 'post_tag pivot table');
        $this->assertTrue(Schema::hasColumn('post_tag', 'post_id') && Schema::hasColumn('post_tag', 'tag_id'), 'post_tag.post_id / tag_id');
        $unique = false;
        foreach (DB::select('PRAGMA index_list(tags)') as $index) {
            if ((int) $index['unique'] === 1 && Schema::indexColumns($index['name']) === ['slug']) {
                $unique = true;
            }
        }
        $this->assertTrue($unique, 'tags.slug must be unique');
    }

    public function testAc1TagPageListsThePostAndThePostShowsChips(): void
    {
        $this->store('Tagged Post', 'laravel, php')->assertRedirect('/posts/tagged-post');
        $this->get('/tags/laravel')->assertOk()->assertSee('Tagged Post')->assertDontSee('Second Post');
        $this->get('/tags/php')->assertOk()->assertSee('Tagged Post');
        $html = $this->get('/posts/tagged-post')->assertOk()->content();
        $this->assertTrue((bool) preg_match('#<a\b[^>]*href="/tags/laravel"[^>]*>\s*laravel\s*</a>#i', $html), 'chip linking to /tags/laravel');
        $this->assertTrue((bool) preg_match('#<a\b[^>]*href="/tags/php"[^>]*>\s*php\s*</a>#i', $html), 'chip linking to /tags/php');
        $this->get('/posts/hello-world')->assertOk()->assertDontSee('href="/tags/', false);
    }

    public function testTagsAreCreatedOnTheFlyAndReused(): void
    {
        $this->store('First Tagged', 'laravel, php')->assertRedirect();
        $this->store('Second Tagged', 'PHP, Testing, php')->assertRedirect();
        $this->assertSame(1, (int) DB::scalar("SELECT count(*) FROM tags WHERE slug = 'php'"), 'existing tags are reused (case-insensitive)');
        $this->assertSame(3, (int) DB::scalar('SELECT count(*) FROM tags'));
        $this->assertSame(2, (int) DB::scalar("SELECT count(*) FROM post_tag pt JOIN tags t ON t.id = pt.tag_id WHERE t.slug = 'php'"));
        $this->get('/tags/php')->assertOk()->assertSee('First Tagged')->assertSee('Second Tagged');
        $this->get('/tags/testing')->assertOk()->assertSee('Second Tagged')->assertDontSee('First Tagged');
    }

    public function testAc2SixTagsFailValidationOnTheTagsField(): void
    {
        $postsBefore = (int) DB::scalar('SELECT count(*) FROM posts');
        $this->store('Too Many Tags', 'a1, b2, c3, d4, e5, f6')->assertRedirect('/posts/create')->assertSessionHasErrors('tags');
        $this->assertSame($postsBefore, (int) DB::scalar('SELECT count(*) FROM posts'), 'no post is created');
        $this->assertSame(0, (int) DB::scalar('SELECT count(*) FROM tags'), 'no tag is created');
        $this->store('Five Tags', 'a1, b2, c3, d4, e5')->assertRedirect('/posts/five-tags')->assertSessionHasNoErrors();
    }

    public function testEditorShowsAndUpdatesTags(): void
    {
        $this->actingAs($this->editorUser());
        $this->assertTrue((bool) preg_match('#<input\b[^>]*name="tags"#i', $this->get('/posts/create')->assertOk()->content()), 'create form needs a tags input');
        $this->store('Editable', 'laravel, php')->assertRedirect('/posts/editable');
        $edit = $this->get('/posts/editable/edit')->assertOk()->content();
        $this->assertTrue((bool) preg_match('#<input\b[^>]*name="tags"[^>]*value="[^"]*laravel[^"]*"#i', $edit)
            || (bool) preg_match('#<input\b[^>]*value="[^"]*laravel[^"]*"[^>]*name="tags"#i', $edit), 'edit form shows the current tags');
        $this->put('/posts/editable', ['title' => 'Editable', 'body' => 'changed', 'tags' => 'php'])->assertRedirect('/posts/editable');
        $html = $this->get('/posts/editable')->content();
        $this->assertStringContainsString('href="/tags/php"', $html);
        $this->assertStringNotContainsString('href="/tags/laravel"', $html);
        $this->get('/tags/laravel')->assertOk()->assertDontSee('Editable');
        $this->put('/posts/editable', ['title' => 'Editable', 'body' => 'changed', 'tags' => 'a1, b2, c3, d4, e5, f6'], ['Referer' => '/posts/editable/edit'])
            ->assertSessionHasErrors('tags');
    }

    public function testTagPageIsPaginatedTenPerPage(): void
    {
        $titles = [];
        for ($i = 1; $i <= 12; $i++) {
            $titles[] = $t = sprintf('Bulk Item %02d', $i);
            $this->store($t, 'bulk')->assertRedirect('/posts/' . self::slugOf($t));
        }
        $page1 = $this->get('/tags/bulk')->assertOk()->content();
        $page2 = $this->get('/tags/bulk?page=2')->assertOk()->content();
        $on1 = array_values(array_filter($titles, static fn ($t) => str_contains($page1, $t)));
        $on2 = array_values(array_filter($titles, static fn ($t) => str_contains($page2, $t)));
        $this->assertCount(10, $on1, 'page 1 lists 10 posts');
        $this->assertCount(2, $on2, 'page 2 lists the remaining 2 posts');
        $this->assertSame([], array_values(array_intersect($on1, $on2)), 'pages do not overlap');
    }

    public function testUnknownTagIs404(): void
    {
        $this->get('/tags/does-not-exist')->assertNotFound();
    }
}
