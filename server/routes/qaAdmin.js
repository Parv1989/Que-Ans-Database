const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { parse } = require('csv-parse/sync');
const router = express.Router();
const QA = require('../models/QA');
const { requireAdmin } = require('../middleware/auth');
const { invalidateQACache } = require('../utils/matcher');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// Setup upload directory for general QA media (images, diagrams, and video files)
const mediaUploadDir = path.join(__dirname, '..', '..', 'public', 'uploads', 'media');
if (!fs.existsSync(mediaUploadDir)) {
  fs.mkdirSync(mediaUploadDir, { recursive: true });
}

const mediaStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, mediaUploadDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    const safeName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, `qa_${Date.now()}_${safeName}${ext}`);
  }
});

const mediaUpload = multer({
  storage: mediaStorage,
  limits: { fileSize: 60 * 1024 * 1024 }, // up to 60MB for images & videos
  fileFilter: (req, file, cb) => {
    const mime = (file.mimetype || '').toLowerCase();
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedExts = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.mp4', '.webm', '.ogg', '.mov', '.m4v'];
    if (mime.startsWith('image/') || mime.startsWith('video/') || allowedExts.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Only image files (jpg, png, webp, svg) and video files (mp4, webm, ogg, mov) are allowed!'));
    }
  }
});

router.use(requireAdmin);

function getField(row, aliases) {
  for (const alias of aliases) {
    if (row[alias] !== undefined && row[alias] !== null && String(row[alias]).trim()) {
      return String(row[alias]).trim();
    }
  }
  const keys = Object.keys(row);
  for (const alias of aliases) {
    const cleanAlias = alias.toLowerCase().replace(/[\s_-]/g, '');
    const foundKey = keys.find((k) => k.toLowerCase().replace(/[\s_-]/g, '') === cleanAlias);
    if (foundKey && row[foundKey] !== undefined && row[foundKey] !== null && String(row[foundKey]).trim()) {
      return String(row[foundKey]).trim();
    }
  }
  return '';
}

// GET /api/admin/qa/sample-csv - downloadable template
router.get('/sample-csv', (req, res) => {
  const sample =
    'question,answer,detailedAnswer,keywords,Image link,Question Image,category,className,bookName,chapterName,questionHeading,questionType,choices,marks\n' +
    '"Change the singular noun Penny to its plural form.","Pennies","","plural noun;singular to plural","","",grammar,"Class 1","English Reader","Chapter 2","A. Change the singular nouns to plural nouns","fill-blank","",1\n' +
    '"Which word is a plural noun?","Geese","","plural noun","","",grammar,"Class 1","English Reader","Chapter 2","B. Choose the plural noun","multiple-choice","Goose;Geese;Foot;Feet",1\n';
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="qa-template.csv"');
  res.send(sample);
});

function csvEscape(field) {
  if (field === null || field === undefined) return '""';
  const str = String(field);
  return '"' + str.replace(/"/g, '""') + '"';
}

// GET /api/admin/qa/export-csv - export all or filtered QAs to CSV with UTF-8 BOM
router.get('/export-csv', async (req, res) => {
  try {
    const { className, bookName, chapterName } = req.query;
    const filter = {};
    if (className && className !== 'All') filter.className = className;
    if (bookName && bookName !== 'All') filter.bookName = bookName;
    if (chapterName && chapterName !== 'All') filter.chapterName = chapterName;

    const items = await QA.find(filter).lean();
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    items.sort((a, b) => {
      const cComp = collator.compare(a.className || '', b.className || '');
      if (cComp !== 0) return cComp;
      const bComp = collator.compare(a.bookName || '', b.bookName || '');
      if (bComp !== 0) return bComp;
      const chComp = collator.compare(a.chapterName || '', b.chapterName || '');
      if (chComp !== 0) return chComp;
      return collator.compare(a.question || '', b.question || '');
    });

    const headers = ['question', 'answer', 'detailedAnswer', 'keywords', 'Image link', 'Question Image', 'category', 'className', 'bookName', 'chapterName', 'questionHeading', 'questionType', 'choices', 'marks'];
    const rows = items.map((doc) => {
      const kw = (doc.keywords || []).join(';');
      return [
        csvEscape(doc.question),
        csvEscape(doc.answer),
        csvEscape(doc.detailedAnswer || ''),
        csvEscape(kw),
        csvEscape(doc.imageUrl || ''),
        csvEscape(doc.questionImageUrl || ''),
        csvEscape(doc.category || 'general'),
        csvEscape(doc.className || 'Class 3'),
        csvEscape(doc.bookName || 'General'),
        csvEscape(doc.chapterName || 'Chapter 1'),
        csvEscape(doc.questionHeading || ''),
        csvEscape(doc.questionType || 'short-answer'),
        csvEscape((doc.choices || []).join(';')),
        csvEscape(doc.marks || 1)
      ].join(',');
    });

    const csvData = '\uFEFF' + [headers.join(','), ...rows].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="qa-export-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csvData);
  } catch (err) {
    console.error('export csv error:', err);
    res.status(500).json({ error: 'Could not export questions to CSV' });
  }
});

// POST /api/admin/qa/bulk-upload  (multipart form field name: "file")
router.post('/bulk-upload', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No CSV file received' });
  }

  let records;
  try {
    let csvContent = req.file.buffer.toString('utf-8');
    // Normalize Windows-1252 / ANSI smart quotes if present
    if (req.file.buffer.includes(0x92) || req.file.buffer.includes(0x93) || req.file.buffer.includes(0x94)) {
      csvContent = req.file.buffer.toString('latin1').replace(/\x92/g, "'").replace(/[\x93\x94]/g, '"');
    }
    // Remove UTF-8 BOM if present
    if (csvContent.charCodeAt(0) === 0xfeff) {
      csvContent = csvContent.slice(1);
    }

    records = parse(csvContent, {
      columns: (headers) => headers.map((h) => h.trim()),
      skip_empty_lines: true,
      trim: true
    });
  } catch (err) {
    return res.status(400).json({ error: 'Could not read this CSV file: ' + err.message });
  }

  const toInsert = [];
  const skipped = [];

  records.forEach((row, idx) => {
    const question = getField(row, ['question', 'Question', 'q']);
    const answer = getField(row, ['answer', 'Answer', 'ans']);
    const detailedAnswer = getField(row, [
      'detailedAnswer', 'detailed_answer', 'detailed answer', 'detailed', 'explanation', 'detail', 'Detailed Answer'
    ]);
    if (!question || !answer) {
      skipped.push({ row: idx + 2, reason: 'Missing question or answer' }); // +2: header row + 1-index
      return;
    }
    const rawKeywords = getField(row, ['keywords', 'Keywords', 'keyword', 'tags']);
    const keywords = rawKeywords
      .split(';')
      .map((k) => k.trim())
      .filter(Boolean);
    const category = getField(row, ['category', 'Category', 'cat']) || 'general';

    // Flexible column headers for class, book, chapter, and image
    const className = getField(row, ['className', 'class', 'Class', 'classname', 'standard', 'grade']) || 'Class 3';
    const bookName = getField(row, ['bookName', 'book', 'Book', 'bookname', 'subject']) || 'General';
    const chapterName = getField(row, ['chapterName', 'chapter', 'Chapter', 'chaptername', 'lesson', 'topic']) || 'Chapter 1';
    const imageUrl = getField(row, [
      'Image link', 'Image Link', 'image link', 'image_link',
      'imageUrl', 'Image URL', 'Image url', 'image_url', 'image url',
      'Image', 'image', 'img', 'photo', 'picture', 'answer_image', 'answerImage',
      'videoUrl', 'Video link', 'video_link', 'video', 'Video URL', 'video url',
      'Media URL', 'mediaUrl', 'Media link', 'media_link', 'media', 'youtube'
    ]);
    const questionImageUrl = getField(row, [
      'questionImageUrl', 'Question Image', 'Question image', 'question_image', 'questionImage', 'q_image'
    ]);

    const questionHeading = getField(row, ['questionHeading', 'heading', 'sectionHeading', 'section', 'groupHeading']);
    const rawQuestionType = getField(row, ['questionType', 'type', 'format']).toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    const questionTypeAliases = {
      short: 'short-answer',
      descriptive: 'short-answer',
      'short answer': 'short-answer',
      'fill in the blank': 'fill-blank',
      'fill in blank': 'fill-blank',
      'fill-in-the-blank': 'fill-blank',
      blank: 'fill-blank',
      mcq: 'multiple-choice',
      'multiple choice': 'multiple-choice',
      'true false': 'true-false',
      'true/false': 'true-false',
      tf: 'true-false'
    };
    const questionType = questionTypeAliases[rawQuestionType] || rawQuestionType || 'short-answer';
    if (!['short-answer', 'fill-blank', 'multiple-choice', 'true-false'].includes(questionType)) {
      skipped.push({ row: idx + 2, reason: `Unsupported question type: ${rawQuestionType}` });
      return;
    }
    const choices = [...new Map(getField(row, ['choices', 'options', 'answerChoices'])
      .split(';').map((choice) => choice.trim()).filter(Boolean)
      .map((choice) => [choice.toLowerCase(), choice])).values()];
    const marksRaw = Number(getField(row, ['marks', 'mark', 'points']) || 1);
    const marks = Number.isFinite(marksRaw) && marksRaw >= 1 ? Math.round(marksRaw) : 1;
    if (questionType === 'multiple-choice' && (choices.length < 2 || !choices.some((choice) => choice.toLowerCase() === answer.toLowerCase()))) {
      skipped.push({ row: idx + 2, reason: 'Multiple-choice rows need at least two choices including the answer' });
      return;
    }
    if (questionType === 'true-false' && !['true', 'false'].includes(answer.trim().toLowerCase())) {
      skipped.push({ row: idx + 2, reason: 'True/false answer must be True or False' });
      return;
    }

    toInsert.push({ question, answer, detailedAnswer, keywords, category, className, bookName, chapterName, imageUrl, questionImageUrl, questionHeading, questionType, choices, marks });
  });

  let inserted = [];
  if (toInsert.length > 0) {
    inserted = await QA.insertMany(toInsert);
    invalidateQACache();
  }

  res.json({
    insertedCount: inserted.length,
    skippedCount: skipped.length,
    skipped
  });
});

// POST /api/admin/qa/upload-media - upload image or video file for QA
router.post('/upload-media', (req, res) => {
  mediaUpload.single('file')(req, res, (err) => {
    if (err) {
      console.error('QA media upload error:', err);
      return res.status(400).json({ error: err.message || 'File upload failed' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'No file was uploaded' });
    }
    const fileUrl = `/uploads/media/${req.file.filename}`;
    const mime = (req.file.mimetype || '').toLowerCase();
    const isVideo = mime.startsWith('video/') || /\.(mp4|webm|ogg|mov|m4v)$/i.test(req.file.filename);
    res.json({
      fileUrl,
      fileName: req.file.originalname,
      mediaType: isVideo ? 'video' : 'image'
    });
  });
});

// GET /api/admin/qa  - list questions, sorted by book & chapter by default, optional filters & search
router.get('/', async (req, res) => {
  try {
    const { search, className, bookName, chapterName, sortBy = 'book_asc' } = req.query;
    let filter = {};
    if (search && search.trim()) {
      const safeSearch = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { question: { $regex: safeSearch, $options: 'i' } },
        { questionHeading: { $regex: safeSearch, $options: 'i' } },
        { answer: { $regex: safeSearch, $options: 'i' } },
        { detailedAnswer: { $regex: safeSearch, $options: 'i' } },
        { keywords: { $regex: safeSearch, $options: 'i' } },
        { className: { $regex: safeSearch, $options: 'i' } },
        { bookName: { $regex: safeSearch, $options: 'i' } },
        { chapterName: { $regex: safeSearch, $options: 'i' } }
      ];
    }
    if (className && className !== 'All') filter.className = className;
    if (bookName && bookName !== 'All') filter.bookName = bookName;
    if (chapterName && chapterName !== 'All') filter.chapterName = chapterName;

    let sortOption = { className: 1, bookName: 1, chapterName: 1, question: 1 };
    if (sortBy === 'newest') sortOption = { createdAt: -1 };
    else if (sortBy === 'oldest') sortOption = { createdAt: 1 };
    else if (sortBy === 'hits') sortOption = { hitCount: -1, createdAt: -1 };
    else if (sortBy === 'alphabetical') sortOption = { question: 1 };

    const items = await QA.find(filter).sort(sortOption).lean();

    // If sorting by book & chapter, apply natural numeric sorting for chapter numbers (e.g. Chapter 2 before Chapter 10)
    if (sortBy === 'book_asc' || !sortBy) {
      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      items.sort((a, b) => {
        const cComp = collator.compare(a.className || '', b.className || '');
        if (cComp !== 0) return cComp;
        const bComp = collator.compare(a.bookName || '', b.bookName || '');
        if (bComp !== 0) return bComp;
        const chComp = collator.compare(a.chapterName || '', b.chapterName || '');
        if (chComp !== 0) return chComp;
        return collator.compare(a.question || '', b.question || '');
      });
    }

    res.json(items);
  } catch (err) {
    console.error('get qa list error:', err);
    res.status(500).json({ error: 'Could not fetch questions: ' + err.message });
  }
});

// POST /api/admin/qa  { question, answer, detailedAnswer, keywords[], category, className, bookName, chapterName, imageUrl }
router.post('/', async (req, res) => {
  try {
    const { question, answer, detailedAnswer, keywords = [], category, className, bookName, chapterName, imageUrl, questionImageUrl, questionHeading = '', questionType = 'short-answer', choices = [], marks = 1 } = req.body;
    if (!question || !answer) {
      return res.status(400).json({ error: 'Question and answer are both required' });
    }
    const normalizedChoices = Array.isArray(choices)
      ? [...new Map(choices.map((choice) => String(choice).trim()).filter(Boolean).map((choice) => [choice.toLowerCase(), choice])).values()]
      : [];
    if (!['short-answer', 'fill-blank', 'multiple-choice', 'true-false'].includes(questionType)) {
      return res.status(400).json({ error: 'Unsupported question type' });
    }
    if (questionType === 'multiple-choice' && (normalizedChoices.length < 2 || !normalizedChoices.some((choice) => choice.toLowerCase() === answer.trim().toLowerCase()))) {
      return res.status(400).json({ error: 'Multiple-choice questions need at least two choices, including the correct answer' });
    }
    if (questionType === 'true-false' && !['true', 'false'].includes(answer.trim().toLowerCase())) {
      return res.status(400).json({ error: 'True/false answer must be True or False' });
    }
    const doc = await QA.create({
      question: question.trim(),
      answer: answer.trim(),
      detailedAnswer: detailedAnswer ? detailedAnswer.trim() : '',
      keywords: keywords.map((k) => k.trim()).filter(Boolean),
      category: category ? category.trim() : 'general',
      className: className ? className.trim() : 'Class 3',
      bookName: bookName ? bookName.trim() : 'General',
      chapterName: chapterName ? chapterName.trim() : 'Chapter 1',
      imageUrl: imageUrl ? imageUrl.trim() : '',
      questionImageUrl: questionImageUrl ? questionImageUrl.trim() : '',
      questionHeading: questionHeading.trim(),
      questionType,
      choices: normalizedChoices,
      marks: Math.max(1, Math.round(Number(marks) || 1))
    });
    invalidateQACache();
    res.status(201).json(doc);
  } catch (err) {
    res.status(500).json({ error: 'Could not save this entry' });
  }
});

// PUT /api/admin/qa/:id
router.put('/:id', async (req, res) => {
  try {
    const { question, answer, detailedAnswer, keywords, category, className, bookName, chapterName, imageUrl, questionImageUrl, questionHeading, questionType, choices, marks } = req.body;
    const update = {};
    if (question !== undefined) update.question = question.trim();
    if (answer !== undefined) update.answer = answer.trim();
    if (detailedAnswer !== undefined) update.detailedAnswer = detailedAnswer.trim();
    if (keywords !== undefined) update.keywords = keywords.map((k) => k.trim()).filter(Boolean);
    if (category !== undefined) update.category = category.trim();
    if (className !== undefined) update.className = className.trim();
    if (bookName !== undefined) update.bookName = bookName.trim();
    if (chapterName !== undefined) update.chapterName = chapterName.trim();
    if (imageUrl !== undefined) update.imageUrl = imageUrl.trim();
    if (questionImageUrl !== undefined) update.questionImageUrl = questionImageUrl.trim();
    if (questionHeading !== undefined) update.questionHeading = questionHeading.trim();
    if (questionType !== undefined) {
      if (!['short-answer', 'fill-blank', 'multiple-choice', 'true-false'].includes(questionType)) {
        return res.status(400).json({ error: 'Unsupported question type' });
      }
      update.questionType = questionType;
    }
    if (choices !== undefined) {
      update.choices = Array.isArray(choices)
        ? [...new Map(choices.map((choice) => String(choice).trim()).filter(Boolean).map((choice) => [choice.toLowerCase(), choice])).values()]
        : [];
    }
    if (marks !== undefined) update.marks = Math.max(1, Math.round(Number(marks) || 1));

    const current = await QA.findById(req.params.id).select('answer questionType choices').lean();
    if (!current) return res.status(404).json({ error: 'Entry not found' });
    const nextAnswer = update.answer || current.answer;
    const nextType = update.questionType || current.questionType || 'short-answer';
    const nextChoices = update.choices || current.choices || [];
    if (nextType === 'multiple-choice' && (nextChoices.length < 2 || !nextChoices.some((choice) => choice.toLowerCase() === nextAnswer.trim().toLowerCase()))) {
      return res.status(400).json({ error: 'Multiple-choice questions need at least two choices, including the correct answer' });
    }
    if (nextType === 'true-false' && !['true', 'false'].includes(nextAnswer.trim().toLowerCase())) {
      return res.status(400).json({ error: 'True/false answer must be True or False' });
    }

    const doc = await QA.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!doc) return res.status(404).json({ error: 'Entry not found' });
    invalidateQACache();
    res.json(doc);
  } catch (err) {
    res.status(500).json({ error: 'Could not update this entry' });
  }
});

// POST /api/admin/qa/bulk-delete
router.post('/bulk-delete', async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'No question IDs provided' });
    }
    const result = await QA.deleteMany({ _id: { $in: ids } });
    invalidateQACache();
    res.json({ deletedCount: result.deletedCount });
  } catch (err) {
    res.status(500).json({ error: 'Could not delete questions: ' + err.message });
  }
});

// DELETE /api/admin/qa/:id
router.delete('/:id', async (req, res) => {
  try {
    const doc = await QA.findByIdAndDelete(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Entry not found' });
    invalidateQACache();
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not delete this entry: ' + err.message });
  }
});

module.exports = router;
