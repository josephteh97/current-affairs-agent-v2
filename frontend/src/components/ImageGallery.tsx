interface Props {
  images: string[];
}

export function ImageGallery({ images }: Props) {
  if (images.length === 0) return null;
  return (
    <div className="gallery-panel">
      <h3 className="gallery-title">Images Found</h3>
      <div className="gallery-grid">
        {images.map((url, i) => (
          <a key={`${url}-${i}`} href={url} target="_blank" rel="noopener noreferrer"
             className="gallery-item">
            <img
              src={url}
              alt={`Image ${i + 1}`}
              className="gallery-img"
              onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
            />
          </a>
        ))}
      </div>
    </div>
  );
}
