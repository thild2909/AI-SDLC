<rss version="2.0">
    <channel>
        <title>Laravel Blog</title>
        <link>/</link>
        <description>Latest posts</description>
        <?php foreach ($posts as $post): ?>
            <item>
                <title><?= e($post->title) ?></title>
                <link><?= e($post->url()) ?></link>
                <guid><?= e($post->url()) ?></guid>
                <pubDate><?= e(gmdate(DATE_RSS, strtotime($post->published_at . ' UTC'))) ?></pubDate>
            </item>
        <?php endforeach; ?>
    </channel>
</rss>
