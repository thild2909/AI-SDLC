<?php

namespace App\Models;

use App\Database\Model;
use App\Support\HtmlString;
use App\Support\Markdown;

/**
 * @property int $id
 * @property int $post_id
 * @property string $author_name
 * @property string $author_email
 * @property string $body Markdown source
 * @property string|null $body_html cached rendering — never trusted for display (rows may predate PT-2026-014)
 */
class Comment extends Model
{
    protected static string $table = 'comments';

    protected static function booted(): void
    {
        static::saving(function (Comment $comment): void {
            $comment->body_html = Markdown::toHtml((string) $comment->body)->toHtml();
        });
    }

    public function post(): ?Post
    {
        return Post::find($this->post_id);
    }

    /** Safe HTML, re-rendered from the Markdown source at display time. */
    public function bodyHtml(): HtmlString
    {
        return Markdown::toHtml((string) $this->body);
    }
}
