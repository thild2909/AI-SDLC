<?php

namespace App\Models;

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

    /** @return list<Comment> approved comments, oldest first */
    public function comments(): array
    {
        return Comment::query()->where('post_id', $this->id)->where('status', Comment::APPROVED)->orderBy('created_at')->orderBy('id')->get();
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
