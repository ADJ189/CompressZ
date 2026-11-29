<script lang="ts">
  import HubHeader from "./HubHeader.svelte";
  import { navigate } from "../router";

  interface Props {
    activeRoute:
      | "compress/images"
      | "compress/pdf"
      | "compress/video"
      | "compress/audio"
      | "compress/gif";
    title: string;
    description: string;
    icon?: string;
  }

  let { activeRoute, title, description, icon = "compress" }: Props = $props();

  const COMPRESS_TOOLS = [
    { id: "compress/images", name: "Images & SVG", icon: "image", desc: "WebP, AVIF, JPEG, PNG & SVG" },
    { id: "compress/pdf", name: "Compress PDF", icon: "pdf", desc: "Structural & target MB" },
    { id: "compress/video", name: "Compress Video", icon: "video", desc: "WebCodecs & FFmpeg" },
    { id: "compress/audio", name: "Compress Audio", icon: "audio", desc: "MP3, AAC, Opus, FLAC" },
    { id: "compress/gif", name: "Compress GIF", icon: "gif", desc: "Bayer & WebM export" },
  ];
</script>

<HubHeader
  {title}
  {description}
  {icon}
  tools={COMPRESS_TOOLS}
  activeToolId={activeRoute}
  onSelectTool={(id) => navigate(id)}
/>
