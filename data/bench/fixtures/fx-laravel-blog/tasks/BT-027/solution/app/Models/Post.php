<?php

namespace App\Models;

use App\Database\DB;
use App\Database\Model;
use App\Support\Str;

/**
 * @property int $id
 * @property int $user_id
 * @property string $title
 * @property string $slug
 * @property string $body
 * @property string|null $published_at
 */
class Post extends Model
{
    protected static string $table = 'posts';

    protected static function booted(): void
    {
        static::creating(function (Post $post): void {
            if (empty($post->slug)) {
                $post->slug = Str::slug($post->title);
            }
        });
    }

    public function author(): ?User
    {
        return User::find($this->user_id);
    }

    /** @return list<Comment> oldest first */
    public function comments(): array
    {
        return Comment::query()->where('post_id', $this->id)->orderBy('created_at')->orderBy('id')->get();
    }

    /** @return list<Tag> */
    public function tags(): array
    {
        return Tag::query()->whereRaw('id IN (SELECT tag_id FROM post_tag WHERE post_id = ?)', [$this->id])->orderBy('name')->get();
    }

    /** @param array<string, string> $tags slug => name (see Tag::parse) */
    public function syncTags(array $tags): void
    {
        DB::transaction(function () use ($tags): void {
            DB::affecting('DELETE FROM post_tag WHERE post_id = ?', [$this->id]);
            foreach ($tags as $slug => $name) {
                $tag = Tag::findOrCreate($slug, $name);
                DB::insert('INSERT OR IGNORE INTO post_tag (post_id, tag_id) VALUES (?, ?)', [$this->id, $tag->id]);
            }
        });
    }

    public function isPublished(): bool
    {
        return $this->published_at !== null && $this->published_at <= now();
    }

    public function url(): string
    {
        return '/posts/' . rawurlencode($this->slug);
    }
}
