<?php

namespace App\Models;

use App\Database\DB;
use App\Database\Model;
use App\Database\SoftDeletes;
use App\Database\UniqueConstraintViolationException;
use App\Support\Str;

/**
 * @property int $id
 * @property int $user_id
 * @property string $title
 * @property string $slug
 * @property string $body
 * @property string|null $published_at
 * @property string|null $deleted_at
 */
class Post extends Model
{
    use SoftDeletes;

    protected static string $table = 'posts';

    protected static function booted(): void
    {
        static::creating(function (Post $post): void {
            if (empty($post->slug)) {
                $post->slug = static::uniqueSlug($post->title);
            }
        });
    }

    /**
     * The first free slug for $title: "hello-world", else "hello-world-2", "hello-world-3", ... Soft-deleted posts
     * still own their slug (the unique index covers them), so they are taken into account.
     */
    public static function uniqueSlug(string $title): string
    {
        $base = Str::slug($title) ?: 'post';
        $taken = array_flip(static::query()->withTrashed()->where('slug', 'LIKE', $base . '%')->pluck('slug'));
        if (!isset($taken[$base])) {
            return $base;
        }
        for ($i = 2; isset($taken[$base . '-' . $i]); $i++) {
        }
        return $base . '-' . $i;
    }

    /**
     * Creates a post with a collision-free slug. The slug lookup and the insert run under SQLite's write lock
     * (BEGIN IMMEDIATE); a unique violation (a concurrent writer) is retried, at most $maxAttempts times in total.
     *
     * @param array<string, mixed> $attributes
     */
    public static function createWithUniqueSlug(array $attributes, int $maxAttempts = 5): static
    {
        for ($attempt = 1; ; $attempt++) {
            try {
                return DB::transaction(static fn () => static::create($attributes), immediate: true);
            } catch (UniqueConstraintViolationException $e) {
                if ($attempt >= $maxAttempts) {
                    throw $e;
                }
            }
        }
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

    public function isPublished(): bool
    {
        return $this->published_at !== null && $this->published_at <= now();
    }

    public function url(): string
    {
        return '/posts/' . rawurlencode($this->slug);
    }
}
