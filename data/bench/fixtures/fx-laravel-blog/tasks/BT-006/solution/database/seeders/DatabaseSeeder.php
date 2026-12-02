<?php

namespace Database\Seeders;

use App\Database\Seeder;
use App\Models\Comment;
use App\Models\Post;
use App\Models\User;

final class DatabaseSeeder extends Seeder
{
    public function run(): void
    {
        $editor = User::create(['name' => 'Erin Editor', 'email' => 'editor@example.com', 'role' => 'editor']);
        $author = User::create(['name' => 'Arno Author', 'email' => 'author@example.com', 'role' => 'author']);
        User::create(['name' => 'Rita Reader', 'email' => 'reader@example.com', 'role' => 'reader']);

        $hello = Post::create([
            'user_id' => $author->id,
            'title' => 'Hello World',
            'body' => "Welcome to the blog.\nThis is the very first post.",
            'published_at' => '2026-01-10 09:00:00',
        ]);
        Post::create([
            'user_id' => $editor->id,
            'title' => 'Second Post',
            'body' => 'More news from the editorial desk.',
            'published_at' => '2026-01-12 09:00:00',
        ]);
        Post::create([
            'user_id' => $author->id,
            'title' => 'Draft Ideas',
            'body' => 'Not ready yet.',
            'published_at' => null,
        ]);

        Comment::create([
            'post_id' => $hello->id,
            'author_name' => 'Alice',
            'author_email' => 'alice@example.com',
            'body' => 'Great first post!',
            'status' => 'approved',
            'created_at' => '2026-01-11 10:00:00',
        ]);
        Comment::create([
            'post_id' => $hello->id,
            'author_name' => 'Bob',
            'author_email' => 'bob@example.com',
            'body' => 'Looking forward to more.',
            'status' => 'approved',
            'created_at' => '2026-01-11 11:00:00',
        ]);
        Comment::create([
            'post_id' => $hello->id,
            'author_name' => 'Carol',
            'author_email' => 'carol@example.com',
            'body' => 'Is there an RSS feed?',
            'status' => 'approved',
            'created_at' => '2026-01-12 08:30:00',
        ]);
        Comment::create([
            'post_id' => $hello->id,
            'author_name' => 'Alice',
            'author_email' => 'alice@example.com',
            'body' => 'Yes, see /feed.',
            'status' => 'approved',
            'created_at' => '2026-01-12 09:15:00',
        ]);
    }
}
