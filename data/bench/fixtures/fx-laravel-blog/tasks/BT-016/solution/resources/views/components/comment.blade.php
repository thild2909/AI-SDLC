<?php /** @var App\Models\Comment $comment — the body is re-rendered safely from Markdown at display time */ ?>
<article class="comment" id="comment-<?= e($comment->id) ?>">
    <header class="comment-meta">
        <strong><?= e($comment->author_name) ?></strong>
        <time datetime="<?= e($comment->created_at) ?>"><?= e(substr((string) $comment->created_at, 0, 10)) ?></time>
    </header>
    <div class="comment-body"><?= e($comment->bodyHtml()) ?></div>
</article>
