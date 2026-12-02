<?php /** @var App\Models\Comment $comment — body_html is rendered by App\Support\Markdown when the comment is stored */ ?>
<article class="comment" id="comment-<?= e($comment->id) ?>">
    <header class="comment-meta">
        <strong><?= e($comment->author_name) ?></strong>
        <time datetime="<?= e($comment->created_at) ?>"><?= e(substr((string) $comment->created_at, 0, 10)) ?></time>
    </header>
    <div class="comment-body"><?= $comment->body_html ?></div>
</article>
