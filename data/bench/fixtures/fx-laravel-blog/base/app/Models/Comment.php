<?php

namespace App\Models;

use App\Database\Model;

/**
 * @property int $id
 * @property int $post_id
 * @property string $author_name
 * @property string $author_email
 * @property string $body
 */
class Comment extends Model
{
    protected static string $table = 'comments';

    public function post(): ?Post
    {
        return Post::find($this->post_id);
    }
}
