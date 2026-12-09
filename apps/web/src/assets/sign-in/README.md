# Sign-in background

`runners-*.jpg` and `runners-*.avif` are resized from a photo by Joshua Tsu on Unsplash
(https://unsplash.com/photos/k27fjLXCuuo), used under the Unsplash License
(https://unsplash.com/license). The photo is not covered by this repository's AGPL-3.0 licence.

Made from the original with ImageMagick and avifenc, metadata stripped:

    magick original.jpg -strip -resize 2048x -interlace JPEG -quality 74 runners-2048.jpg
    avifenc -q 55 -s 4 -y 420 runners-2048.png runners-2048.avif

and the same at 1024 pixels wide.
