<?php

namespace App\Models;

use App\Database\Model;
use App\Support\Markdown;

/**
 * @property int $id
 * @property int $post_id
 * @property string $author_name
 * @property string $author_email
 * @property string $body Markdown source
 * @property string|null $body_html rendered by App\Support\Markdown when the comment is created
 */
class Comment extends Model
{
    protected static string $table = 'comments';

    protected static function booted(): void
    {
        static::creating(function (Comment $comment): void {
            $comment->body_html ??= Markdown::toHtml((string) $comment->body);
        });
    }

    public function post(): ?Post
    {
        return Post::find($this->post_id);
    }
}
