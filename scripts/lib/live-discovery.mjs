/**
 * Live ATS job discovery for all 5 opportunity channels.
 *
 * Queries public, unauthenticated Greenhouse and Ashby job-board JSON APIs
 * so channels never stall permanently when curated static banks are exhausted.
 * Results are normalized into the exact schema expected by
 * scripts/post-daily-opportunities.mjs.
 */

import { dayIndex } from "./eastern.mjs";
import {
  getChannelHistory,
  historyHasOpportunity,
  opportunityKey,
} from "./posted-history.mjs";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const boardCache = new Map();

/**
 * Curated live public ATS boards mapped to metadata.
 * Every slug here was verified to expose a live public JSON feed.
 */
export const ATS_BOARDS = {
  // --- Biotech / Research Institutes / AI-Bio ---
  biohub: {
    provider: "greenhouse",
    slug: "biohub",
    company: "Chan Zuckerberg Biohub",
    companyType: "Nonprofit Biomedical Research Institute",
    mission:
      "Advances fundamental biomedical science and open research technologies across NYC, San Francisco, and Chicago to cure, prevent, or manage all disease.",
    listingsUrl: "https://job-boards.greenhouse.io/biohub",
  },
  arcinstitute: {
    provider: "greenhouse",
    slug: "arcinstitute",
    company: "Arc Institute",
    companyType: "Nonprofit Biomedical Research Institute",
    mission:
      "Accelerates scientific progress on complex human diseases through long-term, curiosity-driven biology, genomics, and foundation models.",
    listingsUrl: "https://job-boards.greenhouse.io/arcinstitute",
  },
  schrdinger: {
    provider: "greenhouse",
    slug: "schrdinger",
    company: "Schrödinger",
    companyType: "Computational Drug Discovery & Physics-Based Software (NYC HQ)",
    mission:
      "Transforms molecular discovery by combining physics-based computational modeling with machine learning to design novel therapeutics and materials.",
    listingsUrl: "https://job-boards.greenhouse.io/schrdinger",
  },
  flatironhealth: {
    provider: "greenhouse",
    slug: "flatironhealth",
    company: "Flatiron Health",
    companyType: "Oncology Real-World Data & Health Tech (NYC HQ)",
    mission:
      "Improves lives by learning from the experience of every person with cancer through real-world oncology data, clinical research, and evidence generation.",
    listingsUrl: "https://job-boards.greenhouse.io/flatironhealth",
  },
  formationbio: {
    provider: "ashby",
    slug: "formationbio",
    company: "Formation Bio",
    companyType: "AI-Driven Drug Development Biotech (NYC HQ)",
    mission:
      "Reimagines drug development by combining AI, software, and in-licensed clinical assets to bring medicines to patients faster and more efficiently.",
    listingsUrl: "https://jobs.ashbyhq.com/formationbio",
  },
  chaidiscovery: {
    provider: "ashby",
    slug: "chaidiscovery",
    company: "Chai Discovery",
    companyType: "Frontier AI Molecular Structure & Drug Design Biotech",
    mission:
      "Builds frontier foundation models to predict and reprogram biomolecular interactions and design novel therapeutics.",
    listingsUrl: "https://jobs.ashbyhq.com/chaidiscovery",
  },
  owkin: {
    provider: "ashby",
    slug: "owkin",
    company: "Owkin",
    companyType: "AI Precision Medicine & Spatial/Pathology Biotech (NYC / Paris)",
    mission:
      "Uses multimodal AI, digital pathology, and spatial biology to discover biomarkers, design clinical trials, and develop precision therapeutics.",
    listingsUrl: "https://jobs.ashbyhq.com/owkin",
  },
  insitro: {
    provider: "ashby",
    slug: "insitro",
    company: "insitro",
    companyType: "Machine Learning & Functional Genomics Drug Discovery Biotech",
    mission:
      "Integrates machine learning, human cellular disease models, and high-content imaging to discover and develop transformative medicines.",
    listingsUrl: "https://jobs.ashbyhq.com/insitro",
  },
  recursionpharmaceuticals: {
    provider: "greenhouse",
    slug: "recursionpharmaceuticals",
    company: "Recursion Pharmaceuticals",
    companyType: "TechBio Drug Discovery & Phenomics Company",
    mission:
      "Decodes biology using automated high-content phenomics, multimodal foundation models, and AI-guided chemistry to industrialize drug discovery.",
    listingsUrl: "https://job-boards.greenhouse.io/recursionpharmaceuticals",
  },
  freenome: {
    provider: "greenhouse",
    slug: "freenome",
    company: "Freenome",
    companyType: "Multiomics Early Cancer Detection Biotech",
    mission:
      "Develops blood-based multiomics screening tests combining cell-free DNA, methylation, and machine learning for early cancer detection.",
    listingsUrl: "https://job-boards.greenhouse.io/freenome",
  },
  calicolabs: {
    provider: "greenhouse",
    slug: "calicolabs",
    company: "Calico Life Sciences",
    companyType: "Aging Biology & Therapeutics R&D Company",
    mission:
      "Harnessing advanced biology, genomics, and computation to understand the mechanisms of aging and develop interventions for age-related disease.",
    listingsUrl: "https://job-boards.greenhouse.io/calicolabs",
  },
  altoslabs: {
    provider: "greenhouse",
    slug: "altoslabs",
    company: "Altos Labs",
    companyType: "Cellular Rejuvenation & Reprogramming Biotech",
    mission:
      "Restores cell health and resilience through cellular rejuvenation programming to reverse disease, injury, and disabilities across life.",
    listingsUrl: "https://job-boards.greenhouse.io/altoslabs",
  },
  newlimit: {
    provider: "greenhouse",
    slug: "newlimit",
    company: "NewLimit",
    companyType: "Epigenetic Reprogramming & Genomics Startup",
    mission:
      "Develops epigenetic reprogramming medicines using pooled single-cell genomics and machine learning to extend human healthspan.",
    listingsUrl: "https://job-boards.greenhouse.io/newlimit",
  },
  beamtherapeutics: {
    provider: "greenhouse",
    slug: "beamtherapeutics",
    company: "Beam Therapeutics",
    companyType: "Precision Base-Editing Genetic Medicines Biotech",
    mission:
      "Develops precision genetic medicines using CRISPR base editing to create lifelong cures for serious genetic diseases.",
    listingsUrl: "https://job-boards.greenhouse.io/beamtherapeutics",
  },
  primemedicine: {
    provider: "greenhouse",
    slug: "primemedicine",
    company: "Prime Medicine",
    companyType: "Prime Editing Gene Therapy Biotech",
    mission:
      "Delivers one-time curative genetic therapies using Prime Editing to precisely search-and-replace disease-causing mutations.",
    listingsUrl: "https://job-boards.greenhouse.io/primemedicine",
  },
  twistbioscience: {
    provider: "greenhouse",
    slug: "twistbioscience",
    company: "Twist Bioscience",
    companyType: "Synthetic DNA, NGS & Biopharma Discovery Platform",
    mission:
      "Manufactures high-throughput silicon-based synthetic DNA, NGS target enrichment, and antibody discovery tools for life sciences.",
    listingsUrl: "https://job-boards.greenhouse.io/twistbioscience",
  },
  elementbiosciences: {
    provider: "greenhouse",
    slug: "elementbiosciences",
    company: "Element Biosciences",
    companyType: "Next-Generation Sequencing & Multiomics Instrumentation",
    mission:
      "Builds high-accuracy benchtop sequencing and multiomic cytoprofiling platforms (AVITI24) uniting genomics and cellular imaging.",
    listingsUrl: "https://job-boards.greenhouse.io/elementbiosciences",
  },
  ultimagenomics: {
    provider: "greenhouse",
    slug: "ultimagenomics",
    company: "Ultima Genomics",
    companyType: "Ultra-High-Throughput Sequencing Platform",
    mission:
      "Unlocks large-scale genomics, single-cell, and spatial biology by dramatically lowering the cost of high-throughput DNA sequencing.",
    listingsUrl: "https://job-boards.greenhouse.io/ultimagenomics",
  },
  ginkgobioworks: {
    provider: "greenhouse",
    slug: "ginkgobioworks",
    company: "Ginkgo Bioworks",
    companyType: "Automated Cell Engineering & Biofoundry Platform",
    mission:
      "Builds automated biological foundries and AI-guided cell engineering platforms to accelerate R&D across pharma, biotech, and biosecurity.",
    listingsUrl: "https://job-boards.greenhouse.io/ginkgobioworks",
  },
  benchling: {
    provider: "ashby",
    slug: "benchling",
    company: "Benchling",
    companyType: "Biotech R&D Cloud & Scientific Data Platform",
    mission:
      "Powers modern biotechnology R&D with cloud software, molecular biology tools, and AI-ready scientific data infrastructure.",
    listingsUrl: "https://jobs.ashbyhq.com/benchling",
  },
  latchbio: {
    provider: "ashby",
    slug: "latchbio",
    company: "LatchBio",
    companyType: "Cloud Bioinformatics & Spatial/Multiomics Data Platform",
    mission:
      "Provides scalable cloud infrastructure and bioinformatics workflows for biopharma teams working on spatial, single-cell, and sequencing data.",
    listingsUrl: "https://jobs.ashbyhq.com/latchbio",
  },
  absci: {
    provider: "ashby",
    slug: "absci",
    company: "Absci",
    companyType: "Generative AI De Novo Antibody Design Biotech (NYC / WA)",
    mission:
      "Combines generative AI with high-throughput wet-lab screening to design de novo therapeutic antibodies at the click of a button.",
    listingsUrl: "https://jobs.ashbyhq.com/absci",
  },
  unlearn: {
    provider: "ashby",
    slug: "unlearn",
    company: "Unlearn.AI",
    companyType: "AI Digital Twins for Clinical Trials Startup",
    mission:
      "Uses machine learning to create prognostic digital twins that make clinical trials in neurology and immunology smaller and faster.",
    listingsUrl: "https://jobs.ashbyhq.com/unlearn",
  },
  biograph: {
    provider: "ashby",
    slug: "biograph",
    company: "Biograph",
    companyType: "Preventive Medicine & Biomarker Diagnostics Startup (NYC / SF)",
    mission:
      "Combines comprehensive imaging, genomics, and blood biomarkers to detect disease early and personalize preventive health.",
    listingsUrl: "https://jobs.ashbyhq.com/biograph",
  },

  // --- Clinical-Stage Biopharma & Pharma ---
  revolutionmedicines: {
    provider: "greenhouse",
    slug: "revolutionmedicines",
    company: "Revolution Medicines",
    companyType: "Clinical-Stage Precision Oncology Biopharma",
    mission:
      "Develops targeted RAS(ON) inhibitors to transform treatment for patients with RAS-addicted cancers.",
    listingsUrl: "https://job-boards.greenhouse.io/revolutionmedicines",
  },
  bridgebio: {
    provider: "greenhouse",
    slug: "bridgebio",
    company: "BridgeBio Pharma",
    companyType: "Commercial & Clinical-Stage Genetic Disease Biopharma",
    mission:
      "Discovers, creates, tests, and delivers transformative medicines to treat patients who suffer from genetic diseases and cancers.",
    listingsUrl: "https://job-boards.greenhouse.io/bridgebio",
  },
  kymeratherapeutics: {
    provider: "greenhouse",
    slug: "kymeratherapeutics",
    company: "Kymera Therapeutics",
    companyType: "Clinical-Stage Targeted Protein Degradation Biopharma",
    mission:
      "Pioneers oral small-molecule protein degraders targeting undrugged pathways in immunology and oncology.",
    listingsUrl: "https://job-boards.greenhouse.io/kymeratherapeutics",
  },
  nurix: {
    provider: "greenhouse",
    slug: "nurix",
    company: "Nurix Therapeutics",
    companyType: "Clinical-Stage Targeted Protein Modulation Biopharma",
    mission:
      "Harnesses the E3 ubiquitin ligase system to discover and develop oral targeted protein degraders for oncology and autoimmune disease.",
    listingsUrl: "https://job-boards.greenhouse.io/nurix",
  },
  dynetherapeutics: {
    provider: "greenhouse",
    slug: "dynetherapeutics",
    company: "Dyne Therapeutics",
    companyType: "Clinical-Stage Neuromuscular Biopharma",
    mission:
      "Builds targeted oligonucleotide therapeutics via its FORCE platform for genetically driven neuromuscular diseases.",
    listingsUrl: "https://job-boards.greenhouse.io/dynetherapeutics",
  },
  eikontherapeutics: {
    provider: "greenhouse",
    slug: "eikontherapeutics",
    company: "Eikon Therapeutics",
    companyType: "Clinical-Stage Super-Resolution Microscopy Biopharma (NYC / CA)",
    mission:
      "Pairs live-cell single-molecule tracking microscopy with medicinal chemistry and engineering to discover novel medicines.",
    listingsUrl: "https://job-boards.greenhouse.io/eikontherapeutics",
  },
  kuraoncology: {
    provider: "greenhouse",
    slug: "kuraoncology",
    company: "Kura Oncology",
    companyType: "Clinical-Stage Precision Oncology Biopharma",
    mission:
      "Develops precision small-molecule medicines targeting menin and farnesyl transferase pathways in hematologic and solid tumors.",
    listingsUrl: "https://job-boards.greenhouse.io/kuraoncology",
  },
  arvinas: {
    provider: "greenhouse",
    slug: "arvinas",
    company: "Arvinas",
    companyType: "Clinical-Stage PROTAC Protein Degradation Biopharma (CT)",
    mission:
      "Pioneers PROTAC targeted protein degraders for oncology and neurodegenerative diseases from New Haven, CT.",
    listingsUrl: "https://job-boards.greenhouse.io/arvinas",
  },
  natera: {
    provider: "greenhouse",
    slug: "natera",
    company: "Natera",
    companyType: "Cell-Free DNA Diagnostics & Oncology Genomics Biopharma",
    mission:
      "Develops personalized cell-free DNA testing across oncology (Signatera MRD), women's health, and organ health.",
    listingsUrl: "https://job-boards.greenhouse.io/natera",
  },

  // --- Venture Capital & Venture Creation ---
  flagshippioneeringinc: {
    provider: "greenhouse",
    slug: "flagshippioneeringinc",
    company: "Flagship Pioneering",
    companyType: "Life Sciences Venture Creation & VC Firm",
    mission:
      "Conceives, creates, funds, and builds first-in-category bioplatform companies across therapeutics, AI biology, and human health.",
    listingsUrl: "https://job-boards.greenhouse.io/flagshippioneeringinc",
  },
  racapitalmanagementllc: {
    provider: "greenhouse",
    slug: "racapitalmanagementllc",
    company: "RA Capital Management",
    companyType: "Life Sciences & Healthcare Venture Capital / Multi-Stage Investor",
    mission:
      "Invests in evidence-based healthcare and life sciences companies from company creation through public markets, backed by TechAtlas scientific mapping.",
    listingsUrl: "https://job-boards.greenhouse.io/racapitalmanagementllc",
  },
  a16z: {
    provider: "greenhouse",
    slug: "a16z",
    company: "Andreessen Horowitz (a16z Bio + Health)",
    companyType: "Venture Capital Firm (Bio + Health Practice)",
    mission:
      "Backs founders building at the intersection of biology, AI, engineering, and healthcare delivery.",
    listingsUrl: "https://job-boards.greenhouse.io/a16z",
  },
  generatebiomedicines: {
    provider: "greenhouse",
    slug: "generatebiomedicines",
    company: "Generate:Biomedicines",
    companyType: "Flagship-Founded Generative Biology Startup",
    mission:
      "Uses generative AI to program novel protein therapeutics across antibodies, peptides, enzymes, and cell therapies.",
    listingsUrl: "https://job-boards.greenhouse.io/generatebiomedicines",
  },
  sendabiosciences: {
    provider: "greenhouse",
    slug: "sendabiosciences",
    company: "Sail Biomedicines",
    companyType: "Flagship-Founded Programmable RNA Medicines Startup",
    mission:
      "Designs endless RNA (eRNA) therapeutics and AI-guided nanoparticle delivery platforms to unlock new genetic medicines.",
    listingsUrl: "https://job-boards.greenhouse.io/sendabiosciences",
  },
  strandtherapeutics: {
    provider: "greenhouse",
    slug: "strandtherapeutics",
    company: "Strand Therapeutics",
    companyType: "MIT-Spinoff Programmable mRNA Biotech Startup",
    mission:
      "Builds synthetic-biology programmable mRNA therapies capable of cell-type-specific expression in oncology and immunology.",
    listingsUrl: "https://job-boards.greenhouse.io/strandtherapeutics",
  },
  cellarity: {
    provider: "greenhouse",
    slug: "cellarity",
    company: "Cellarity",
    companyType: "Flagship-Founded Cell-State Drug Discovery Startup",
    mission:
      "Discovers medicines targeting whole cell states rather than single proteins using single-cell transcriptomics and machine learning.",
    listingsUrl: "https://job-boards.greenhouse.io/cellarity",
  },

  // --- Spatial Biology & Computational Pathology ---
  pathai: {
    provider: "greenhouse",
    slug: "pathai",
    company: "PathAI",
    companyType: "AI-Powered Digital Pathology & Spatial Biomarker Biotech",
    mission:
      "Applies deep learning to digital histopathology and tissue microenvironment imaging to accelerate drug development and precision diagnostics.",
    listingsUrl: "https://job-boards.greenhouse.io/pathai",
  },
  noetik: {
    provider: "greenhouse",
    slug: "noetik",
    company: "Noetik",
    companyType: "Spatial Biology & Multimodal Foundation Models Biotech",
    mission:
      "Trains self-supervised foundation models on massive human spatial transcriptomics and multiplex proteomics tumor datasets for precision oncology.",
    listingsUrl: "https://job-boards.greenhouse.io/noetik",
  },
};

export const CHANNEL_BOARDS = {
  biotech: [
    "biohub",
    "schrdinger",
    "formationbio",
    "flatironhealth",
    "arcinstitute",
    "beamtherapeutics",
    "primemedicine",
    "calicolabs",
    "altoslabs",
    "recursionpharmaceuticals",
    "freenome",
    "insitro",
    "twistbioscience",
    "elementbiosciences",
    "ultimagenomics",
    "ginkgobioworks",
  ],
  pharma: [
    "eikontherapeutics",
    "arvinas",
    "revolutionmedicines",
    "bridgebio",
    "kymeratherapeutics",
    "nurix",
    "dynetherapeutics",
    "kuraoncology",
    "natera",
  ],
  vc: [
    "flagshippioneeringinc",
    "racapitalmanagementllc",
    "a16z",
    "generatebiomedicines",
    "sendabiosciences",
    "strandtherapeutics",
    "cellarity",
  ],
  entrepreneurship: [
    "chaidiscovery",
    "absci",
    "newlimit",
    "latchbio",
    "unlearn",
    "biograph",
    "benchling",
  ],
  spatial: [
    "noetik",
    "pathai",
    "owkin",
    "biohub",
    "arcinstitute",
    "eikontherapeutics",
    "elementbiosciences",
    "ultimagenomics",
    "insitro",
    "altoslabs",
    "calicolabs",
    "newlimit",
    "latchbio",
    "natera",
    "freenome",
    "twistbioscience",
  ],
};

const EXCLUDE_TITLE_RE =
  /\b(accountant|accounting|accounts payable|accounts receivable|payroll|tax\b|audit|billing|collections|receptionist|executive assistant|admin(?:istrative)? assistant|office manager|janitor|custodian|sanitation|security guard|courier|driver|warehouse|shipping|receiving|facilities technician|maintenance technician|hvac|electrician|plumber|phlebotomist|registered nurse|nurse practitioner|medical assistant|licensed practical nurse|paralegal|legal assistant|customer service rep|call center|help desk|it support|desktop support|recruiter|recruiting coordinator|talent acquisition|sourcer|hr coordinator|human resources|benefits specialist|compensation analyst|workday admin|sales representative|territory manager|account executive|inside sales|field sales|regional sales|medical science liaison|field reimbursement|patient access|hospitality|chef|barista|housekeeping|events? space|event coordinator|event manager|marketing|communications|social media|public relations|brand manager|editorial|investor services|business systems|materials scien|atomic layer|battery|semiconductor|oled|polymer|aerospace|lab operator|specimen processor|ehr\b|general application|don't see your role|future opportunities|talent community|expression of interest)\b/i;

const SCIENCE_TITLE_RE =
  /\b(scientist|biologist|bioinformatics|computational|genomics|proteomics|transcriptomics|immunolog|oncolog|neuroscien|genetics|molecular|cell biology|microbiology|biochemistry|structural biology|medicinal chemistry|pharmacology|toxicology|pathology|histology|microscopy|imaging|assay|crispr|gene editing|rna|protein|antibody|biologics|biomarker|translational|discovery|research associate|research scientist|research fellow|postdoc|postdoctoral|fellow|data scientist|machine learning|ai scientist|deep learning|ml engineer|research engineer|scientific|r&d|preclinical|clinical research|clinical development|biostatistics|biostatistician|epidemiology|synthetic biology|bioengineer|biomedical|automation scientist|intern|co-op)\b/i;

const VC_TITLE_RE =
  /\b(venture|associate|analyst|fellow|principal|investing|investment|origination|business development|corporate development|strategy|strategic|portfolio|newco|company creation|entrepreneur|founder|chief of staff|scientist|computational|bio)\b/i;

const SPATIAL_TITLE_RE =
  /\b(spatial|single[- ]?cell|transcriptomic|pathology|histopatholog|histolog|microscop|imaging|image analysis|computer vision|multiplex|immunofluorescen|tissue|microenvironment|cytoprofil|cell atlas|multi[- ]?omic|genomic|bioinformatic|computational biolog|proteomic|phenotyping|multimodal|foundation model)\b/i;

const SPATIAL_BODY_RE =
  /\b(spatial transcriptomics|spatial biology|spatial proteomics|visium|xenium|cosmx|merfish|seqfish|merscope|slide-seq|single[- ]?cell rna|scrna|snrna|digital pathology|whole[- ]?slide|histopathology|multiplex imaging|immunofluorescence|codex|cycif|super-resolution microscopy|live-cell imaging|tissue microenvironment|tumor microenvironment|cell atlas|high-content imaging|virtual tissue)\b/i;

const NYC_PRIORITY_RE =
  /\b(new york|nyc|manhattan|brooklyn|bronx|queens|long island|jersey city|hoboken|new jersey|princeton|tarrytown|westchester|new haven|connecticut|cambridge|boston|waltham|watertown|remote)\b/i;

const US_LOCATION_RE =
  /\b(united states|usa|u\.s\.|remote|new york|ny\b|nj\b|ct\b|ma\b|ca\b|pa\b|md\b|wa\b|tx\b|il\b|nc\b|co\b|ut\b|boston|cambridge|san francisco|south san francisco|redwood city|palo alto|san diego|seattle|chicago|austin|philadelphia|new haven|waltham|watertown|menlo park|foster city|emeryville|burlingame|berkeley|braintree|lexington|bedford|north carolina|california|massachusetts|washington|connecticut|new jersey|texas|illinois|maryland|pennsylvania|utah)\b/i;

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&rsquo;|&lsquo;/gi, "'")
    .replace(/&rdquo;|&ldquo;/gi, '"')
    .replace(/&mdash;|&ndash;/gi, " - ")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCharCode(code) : " ";
    });
}

function htmlToLines(html) {
  let text = decodeHtmlEntities(html);
  // Greenhouse often double-encodes HTML inside JSON content
  if (/&lt;[a-z/]/i.test(text)) {
    text = decodeHtmlEntities(text);
  }
  text = text
    .replace(/<script[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style[\s\S]*?<\/style>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function truncateClean(str, maxLen) {
  const s = String(str || "").replace(/\s+/g, " ").trim();
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[,;:\s]+$/, "")}…`;
}

function extractSections(lines, fallbackCompany, fallbackTitle) {
  let mode = "intro";
  const intro = [];
  const resp = [];
  const qual = [];

  for (const raw of lines) {
    const clean = raw.replace(/^[-•*·]\s*/, "").trim();
    if (!clean || clean.length < 4) continue;
    // Skip EEO / salary boilerplate headers
    if (
      /^(equal opportunity|eeo|benefits|compensation|about\s+us|why\s+join|our\s+benefits|pay\s+transparency|privacy\s+notice)/i.test(
        clean,
      )
    ) {
      if (resp.length >= 2 && qual.length >= 2) break;
      mode = "other";
      continue;
    }
    if (
      /^(what you.?ll do|responsibilities|key responsibilities|role responsibilities|in this role|the role|your impact|duties|what you will do)/i.test(
        clean,
      ) &&
      clean.length < 70
    ) {
      mode = "resp";
      continue;
    }
    if (
      /^(qualifications|what you.?ll bring|requirements|minimum qualifications|basic qualifications|preferred qualifications|who you are|about you|skills & experience|what we.?re looking for|education|experience)/i.test(
        clean,
      ) &&
      clean.length < 70
    ) {
      mode = "qual";
      continue;
    }

    const isBullet = /^[-•*·]\s*/.test(raw);
    if (mode === "intro" && !isBullet && clean.length >= 45 && intro.length < 3) {
      if (!/^(location|department|employment type|job id|req id|salary)/i.test(clean)) {
        intro.push(clean);
      }
    } else if (mode === "resp" && resp.length < 4 && clean.length >= 20) {
      resp.push(truncateClean(clean, 175));
    } else if (mode === "qual" && qual.length < 4 && clean.length >= 18) {
      qual.push(truncateClean(clean, 175));
    }
  }

  const description = truncateClean(
    intro.join(" ") ||
      `${fallbackTitle} at ${fallbackCompany}. See the full posting link below for complete role details, team context, and application instructions.`,
    360,
  );

  const responsibilities = resp.length
    ? resp.slice(0, 3)
    : [
        `Contribute directly to ${fallbackCompany}'s core scientific, computational, or translational programs in this role.`,
        "Collaborate across multidisciplinary R&D, engineering, and/or clinical teams to advance key milestones.",
      ];

  const qualifications = qual.length
    ? qual.slice(0, 3)
    : [
        "Relevant graduate (PhD/MS) or postdoctoral training, or equivalent hands-on experience in life sciences, computation, or biopharma.",
        "See full job description for specific technical requirements, seniority level, and preferred background.",
      ];

  return { description, responsibilities, qualifications };
}

function cleanCompanyName(boardMeta, jobTitle) {
  // Flagship Pioneering posts many FL* stealth-startup jobs on its board; keep attribution clear.
  if (boardMeta.slug === "flagshippioneeringinc" && /\bFL\d+\b/.test(jobTitle)) {
    const m = jobTitle.match(/\b(FL\d+)\b/);
    return `Flagship Pioneering (${m[1]})`;
  }
  return boardMeta.company;
}

async function fetchGreenhouseBoard(boardMeta) {
  const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(boardMeta.slug)}/jobs?content=true`;
  const res = await fetch(url, {
    headers: { accept: "application/json", "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return [];
  const data = await res.json();
  return (data.jobs || []).map((j) => {
    const lines = htmlToLines(j.content || "");
    return {
      boardKey: boardMeta.slug,
      company: cleanCompanyName(boardMeta, j.title || ""),
      companyType: boardMeta.companyType,
      mission: boardMeta.mission,
      position: String(j.title || "").trim(),
      location: String(j.location?.name || "United States").trim(),
      applyUrl: String(j.absolute_url || "").trim(),
      listingsUrl: boardMeta.listingsUrl,
      department: (j.departments || []).map((d) => d.name).join(", "),
      lines,
      plainText: lines.join(" "),
      updatedAt: j.updated_at || j.first_published || "",
    };
  });
}

async function fetchAshbyBoard(boardMeta) {
  const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(boardMeta.slug)}`;
  const res = await fetch(url, {
    headers: { accept: "application/json", "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return [];
  const data = await res.json();
  return (data.jobs || [])
    .filter((j) => j.isListed !== false)
    .map((j) => {
      const lines = j.descriptionPlain
        ? String(j.descriptionPlain)
            .split(/\r?\n/)
            .map((l) => l.replace(/\s+/g, " ").trim())
            .filter(Boolean)
        : htmlToLines(j.descriptionHtml || "");
      const locParts = [j.location];
      if (j.isRemote && !/remote/i.test(String(j.location || ""))) {
        locParts.push("Remote");
      }
      return {
        boardKey: boardMeta.slug,
        company: boardMeta.company,
        companyType: boardMeta.companyType,
        mission: boardMeta.mission,
        position: String(j.title || "").trim(),
        location: locParts.filter(Boolean).join(" / ") || "United States",
        applyUrl: String(j.jobUrl || j.applyUrl || "").trim(),
        listingsUrl: boardMeta.listingsUrl,
        department: [j.department, j.team].filter(Boolean).join(", "),
        lines,
        plainText: lines.join(" "),
        updatedAt: j.publishedAt || "",
      };
    });
}

export async function fetchBoardJobs(boardKey) {
  if (boardCache.has(boardKey)) return boardCache.get(boardKey);
  const meta = ATS_BOARDS[boardKey];
  if (!meta) return [];
  try {
    const jobs =
      meta.provider === "ashby"
        ? await fetchAshbyBoard(meta)
        : await fetchGreenhouseBoard(meta);
    boardCache.set(boardKey, jobs);
    return jobs;
  } catch {
    boardCache.set(boardKey, []);
    return [];
  }
}

function matchesChannel(channelId, job) {
  const title = job.position;
  const dept = job.department || "";
  if (!title || !job.applyUrl) return false;
  if (EXCLUDE_TITLE_RE.test(title)) return false;

  // Prefer US / Remote roles for NYC bio grad & postdoc audience.
  const loc = job.location || "";
  if (loc && !US_LOCATION_RE.test(loc) && !/global|hybrid/i.test(loc)) {
    return false;
  }

  // Filter a16z specifically to Bio + Health roles
  if (job.boardKey === "a16z") {
    const bioSignal = /\b(bio\s*\+\s*health|biotech|therapeutics|life science|healthcare investing|clinical)\b/i;
    if (!bioSignal.test(`${title} ${dept}`)) {
      return false;
    }
  }

  if (channelId === "spatial") {
    const titleHit = SPATIAL_TITLE_RE.test(title);
    const bodyHit = SPATIAL_BODY_RE.test(job.plainText.slice(0, 5000));
    if (job.boardKey === "noetik") {
      return SCIENCE_TITLE_RE.test(title) || titleHit;
    }
    if (job.boardKey === "pathai") {
      return (SCIENCE_TITLE_RE.test(title) || titleHit) && !/\bclinical trial associate\b/i.test(title);
    }
    return (titleHit && bodyHit) || (SCIENCE_TITLE_RE.test(title) && bodyHit);
  }

  if (channelId === "vc") {
    if (
      job.boardKey === "flagshippioneeringinc" ||
      job.boardKey === "racapitalmanagementllc" ||
      job.boardKey === "a16z"
    ) {
      return VC_TITLE_RE.test(title) || SCIENCE_TITLE_RE.test(title);
    }
    // For VC-backed bioplatforms, highlight strategy/BD/fellowship/venture/leadership/science roles
    return (
      /\b(business development|corporate development|strategy|chief of staff|venture|fellow|alliance|partnerships|scientist|computational|principal|director)\b/i.test(
        title,
      ) && !/\b(intern)\b/i.test(title)
    );
  }

  if (channelId === "entrepreneurship") {
    return (
      SCIENCE_TITLE_RE.test(title) ||
      /\b(founding|founder|entrepreneur|venture|product manager|chief of staff|strategy|business development|forward deployed|solutions architect|head of)\b/i.test(
        title,
      )
    );
  }

  // biotech & pharma
  return SCIENCE_TITLE_RE.test(title);
}

function scoreCandidate(channelId, job, date) {
  let score = 0;
  if (NYC_PRIORITY_RE.test(job.location)) score += 30;
  if (/\b(new york|nyc|manhattan|brooklyn)\b/i.test(job.location)) score += 20;
  if (/\b(scientist|postdoc|fellow|computational|bioinformatics|associate)\b/i.test(job.position)) {
    score += 15;
  }
  if (channelId === "spatial" && /\b(spatial|single[- ]?cell|pathology|imaging|microscop)\b/i.test(job.position)) {
    score += 40;
  }
  if (channelId === "vc" && ["flagshippioneeringinc", "racapitalmanagementllc", "a16z"].includes(job.boardKey)) {
    score += 35;
  }
  if (channelId === "entrepreneurship" && /\b(founding|venture|entrepreneur|fellow|startup|FL\d+)\b/i.test(`${job.position} ${job.company}`)) {
    score += 25;
  }
  // Small deterministic daily tie-breaker so we rotate across companies instead of repeating one board
  score += dayIndex(`${date}:${channelId}:${job.company}:${job.position}`, 11);
  return score;
}

/**
 * Discover fresh, unposted live opportunities for a channel from public ATS APIs.
 * Returns normalized opportunity objects ready for link verification & Slack posting.
 */
export async function discoverLiveOpportunities(
  channelId,
  {
    history = null,
    excludeKeys = new Set(),
    excludeUrls = new Set(),
    date = "2026-01-01",
    limit = 12,
    maxPerBoard = 3,
  } = {},
) {
  const boardKeys = CHANNEL_BOARDS[channelId] || [];
  if (!boardKeys.length) return [];

  // Fetch boards in parallel in small batches
  const allJobs = [];
  const batchSize = 6;
  for (let i = 0; i < boardKeys.length; i += batchSize) {
    const batch = boardKeys.slice(i, i + batchSize);
    const results = await Promise.all(batch.map((k) => fetchBoardJobs(k)));
    for (const list of results) allJobs.push(...list);
  }

  const seenUrls = new Set(
    [...excludeUrls].map((u) => String(u || "").trim().replace(/\/+$/, "").toLowerCase()),
  );
  const seenKeys = new Set(excludeKeys);
  const historyKeys = history ? getChannelHistory(history, channelId).keys : [];
  const filtered = [];

  for (const job of allJobs) {
    if (!matchesChannel(channelId, job)) continue;
    const key = opportunityKey(job);
    const normUrl = job.applyUrl.trim().replace(/\/+$/, "").toLowerCase();
    if (seenKeys.has(key) || seenUrls.has(normUrl)) continue;
    if (historyKeys.length && historyHasOpportunity(historyKeys, job)) continue;
    seenKeys.add(key);
    seenUrls.add(normUrl);
    filtered.push({ job, score: scoreCandidate(channelId, job, date) });
  }

  filtered.sort((a, b) => b.score - a.score);

  // Cap candidates per board so results stay diverse across companies
  const perBoard = new Map();
  const picked = [];
  for (const { job } of filtered) {
    const c = perBoard.get(job.boardKey) || 0;
    if (c >= maxPerBoard) continue;
    perBoard.set(job.boardKey, c + 1);
    const { description, responsibilities, qualifications } = extractSections(
      job.lines,
      job.company,
      job.position,
    );
    const respStr = responsibilities.join("; ");
    const qualStr = qualifications.join("; ");
    picked.push({
      company: job.company,
      companyType: job.companyType,
      mission: job.mission,
      location: job.location,
      listingsUrl: job.listingsUrl,
      featured: {
        position: job.position,
        description,
        responsibilities: respStr,
        qualifications: qualStr,
        applyUrl: job.applyUrl,
      },
      postedBy: null,
      discoveredLive: true,
    });
    if (picked.length >= limit) break;
  }

  return picked;
}
