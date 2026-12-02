<?php $__extends = 'layouts.app'; $title = $post === null ? 'New post' : 'Edit ' . $post->title; ?>
<h1><?= e($title) ?></h1>
<form method="POST" action="<?= e($post === null ? '/posts' : $post->url()) ?>" class="post-form">
    <?= csrf_field() ?>
    <?php if ($post !== null): ?><?= method_field('PUT') ?><?php endif; ?>
    <label for="title">Title</label>
    <input id="title" name="title" required maxlength="200" value="<?= e(old('title', $post?->title)) ?>">
    <label for="body">Body</label>
    <textarea id="body" name="body" rows="12" required><?= e(old('body', $post?->body)) ?></textarea>
    <label for="tags">Tags (comma separated, at most 5)</label>
    <input id="tags" name="tags" maxlength="500" value="<?= e(old('tags', $tags ?? '')) ?>">
    <label for="published_at">Publish at (UTC, YYYY-MM-DD HH:MM:SS; empty = draft)</label>
    <input id="published_at" name="published_at" value="<?= e(old('published_at', $post?->published_at)) ?>">
    <button type="submit" class="btn">Save</button>
</form>
